from __future__ import annotations

import html
import os
import tempfile
import uuid
import zipfile
from pathlib import Path
from typing import Any, Literal

from server.storage import Storage


def export_project_archive(
    storage: Storage,
    project_id: str,
    volume_id: str | None = None,
    format: Literal["cbz", "zip", "epub"] = "cbz",
    target_path: str | None = None,
    scope: Literal["finished_only", "all"] = "finished_only",
) -> tuple[Path, int, int]:
    """Export translated manga pages directly to a CBZ, ZIP, or EPUB file on disk.

    ``finished_only`` packs the finished pages. ``all`` packs every page in
    order: its translation when there is one, otherwise the original image as
    a placeholder, so the book keeps its page count.

    Returns: (output_path, page_count, file_size_bytes)
    """
    project = storage.get_project(project_id)
    all_pages = storage.list_pages(project_id, volume_id)

    def usable(relative: str | None) -> Path | None:
        if not relative:
            return None
        try:
            full_path = storage.resolve_file(relative)
        except Exception:
            return None
        return full_path if full_path.is_file() and full_path.stat().st_size > 0 else None

    exportable_pages: list[Path] = []
    for page in all_pages:
        result = usable(page.get("resultPath"))
        if page.get("status") == "finished" and result is not None:
            exportable_pages.append(result)
        elif scope == "all":
            fallback = result or usable(page.get("originalPath"))
            if fallback is not None:
                exportable_pages.append(fallback)

    if not exportable_pages:
        raise ValueError(f"项目「{project.get('title', project_id)}」暂无可导出的已完成翻译页面")

    # Determine destination output path
    fmt = format.lower().strip()
    if fmt not in ("cbz", "zip", "epub"):
        fmt = "cbz"

    title = project.get("title", "translated_manga").strip() or "translated_manga"
    if volume_id:
        # Find volume title if applicable
        for vol in storage.list_volumes(project_id):
            if vol["id"] == volume_id:
                title = f"{title}_{vol['name']}"
                break

    if target_path and target_path.strip():
        out_path = Path(target_path.strip()).resolve()
        out_path.parent.mkdir(parents=True, exist_ok=True)
    else:
        temp_dir = Path(tempfile.gettempdir()) / "manga_translator_exports"
        temp_dir.mkdir(parents=True, exist_ok=True)
        safe_title = "".join(c for c in title if c.isalnum() or c in (" ", "_", "-")).strip() or "export"
        out_path = temp_dir / f"{safe_title}_{uuid.uuid4().hex[:8]}.{fmt}"

    # Package files according to format using a sibling temp file + atomic replace
    # so failures or crashes never truncate an existing archive or leave partial outputs.
    tmp_path = out_path.with_name(f".{out_path.name}.{uuid.uuid4().hex[:8]}.part")
    try:
        if fmt in ("cbz", "zip"):
            # Comic book archives (CBZ) use standard zip with uncompressed images for instant page-flipping
            with zipfile.ZipFile(tmp_path, "w", compression=zipfile.ZIP_STORED) as zf:
                for index, img_path in enumerate(exportable_pages, 1):
                    zf.write(img_path, arcname=f"images/{index:04d}{_suffix(img_path)}")
        elif fmt == "epub":
            _build_epub(tmp_path, title, exportable_pages)
        os.replace(tmp_path, out_path)
    except BaseException:
        try:
            tmp_path.unlink(missing_ok=True)
        except OSError:
            pass
        raise

    file_size = out_path.stat().st_size
    return out_path, len(exportable_pages), file_size


_MEDIA_TYPES = {".png": "image/png", ".jpg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif"}


def _suffix(path: Path) -> str:
    suffix = path.suffix.lower()
    if suffix == ".jpeg":
        return ".jpg"
    return suffix if suffix in _MEDIA_TYPES else ".png"


def _build_epub(out_path: Path, title: str, pages: list[Path]) -> None:
    """Build a valid EPUB 3 fixed-layout picture book archive."""
    escaped_title = html.escape(title)
    book_uuid = f"urn:uuid:{uuid.uuid4()}"

    with zipfile.ZipFile(out_path, "w") as zf:
        # 1. First entry must be mimetype stored uncompressed
        zf.writestr(
            "mimetype",
            "application/epub+zip",
            compress_type=zipfile.ZIP_STORED,
        )

        # 2. META-INF/container.xml
        container_xml = (
            '<?xml version="1.0" encoding="UTF-8"?>\n'
            '<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">\n'
            "  <rootfiles>\n"
            '    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>\n'
            "  </rootfiles>\n"
            "</container>\n"
        )
        zf.writestr("META-INF/container.xml", container_xml, compress_type=zipfile.ZIP_DEFLATED)

        # 3. Write images and generate manifest/spine
        manifest_items = []
        spine_items = []
        nav_items = []

        for index, img_path in enumerate(pages, 1):
            name = f"{index:04d}"
            suffix = _suffix(img_path)
            zf.write(img_path, arcname=f"OEBPS/images/{name}{suffix}", compress_type=zipfile.ZIP_DEFLATED)

            # XHTML Page
            page_xhtml = (
                '<!doctype html>\n'
                '<html xmlns="http://www.w3.org/1999/xhtml">\n'
                "<head>\n"
                '  <meta name="viewport" content="width=device-width, height=device-height"/>\n'
                f"  <title>第 {index} 页</title>\n"
                "</head>\n"
                '<body style="margin:0;padding:0;background-color:#000;">\n'
                f'  <img src="../images/{name}{suffix}" style="width:100%;height:100%;object-fit:contain;display:block;" alt="第 {index} 页"/>\n'
                "</body>\n"
                "</html>\n"
            )
            zf.writestr(f"OEBPS/pages/{name}.xhtml", page_xhtml, compress_type=zipfile.ZIP_DEFLATED)

            manifest_items.append(
                f'    <item id="img{index}" href="images/{name}{suffix}" media-type="{_MEDIA_TYPES[suffix]}"/>\n'
                f'    <item id="page{index}" href="pages/{name}.xhtml" media-type="application/xhtml+xml"/>'
            )
            spine_items.append(f'    <itemref idref="page{index}"/>')
            nav_items.append(f'      <li><a href="pages/{name}.xhtml">第 {index} 页</a></li>')

        # 4. OEBPS/nav.xhtml
        nav_xhtml = (
            '<!doctype html>\n'
            '<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">\n'
            "<head><title>目录</title></head>\n"
            "<body>\n"
            '  <nav epub:type="toc" id="toc">\n'
            "    <ol>\n"
            + "\n".join(nav_items) + "\n"
            "    </ol>\n"
            "  </nav>\n"
            "</body>\n"
            "</html>\n"
        )
        zf.writestr("OEBPS/nav.xhtml", nav_xhtml, compress_type=zipfile.ZIP_DEFLATED)

        # 5. OEBPS/content.opf
        content_opf = (
            '<?xml version="1.0" encoding="UTF-8"?>\n'
            '<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="book-id">\n'
            '  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">\n'
            f'    <dc:identifier id="book-id">{book_uuid}</dc:identifier>\n'
            f"    <dc:title>{escaped_title}</dc:title>\n"
            "    <dc:language>zh</dc:language>\n"
            "  </metadata>\n"
            "  <manifest>\n"
            '    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>\n'
            + "\n".join(manifest_items) + "\n"
            "  </manifest>\n"
            "  <spine>\n"
            + "\n".join(spine_items) + "\n"
            "  </spine>\n"
            "</package>\n"
        )
        zf.writestr("OEBPS/content.opf", content_opf, compress_type=zipfile.ZIP_DEFLATED)
