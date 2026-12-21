from __future__ import annotations

import os
import platform
import sys
from typing import Any

from server.credentials import CredentialVault


def get_system_info() -> dict[str, Any]:
    """Inspect current runtime, platform, and GPU hardware capabilities."""
    info: dict[str, Any] = {
        "os": platform.system(),
        "osRelease": platform.release(),
        "arch": platform.machine(),
        "pythonVersion": sys.version.split()[0],
        "cudaAvailable": False,
        "cudaDeviceName": None,
        "cudaDeviceCount": 0,
        "vramTotalBytes": None,
        "vramTotalFormatted": None,
        "mpsAvailable": False,
    }

    try:
        import torch

        info["torchVersion"] = torch.__version__

        # Check CUDA
        if torch.cuda.is_available():
            info["cudaAvailable"] = True
            info["cudaDeviceCount"] = torch.cuda.device_count()
            info["cudaDeviceName"] = torch.cuda.get_device_name(0)
            device_props = torch.cuda.get_device_properties(0)
            total_vram = getattr(device_props, "total_memory", 0)
            info["vramTotalBytes"] = total_vram
            info["vramTotalFormatted"] = f"{total_vram / (1024 ** 3):.2f} GB"
        
        # Check macOS MPS
        if hasattr(torch.backends, "mps") and torch.backends.mps.is_available():
            info["mpsAvailable"] = True
    except Exception:
        pass

    return info


def _is_english(locale: str | None) -> bool:
    return bool(locale and locale.strip().lower().startswith("en"))


def generate_heuristic_diagnosis(
    metrics: dict[str, Any],
    system_info: dict[str, Any] | None = None,
    locale: str | None = None,
) -> dict[str, Any]:
    """Generate expert heuristic performance insights and tuning suggestions."""
    if system_info is None:
        system_info = get_system_info()

    is_en = _is_english(locale)
    total_pages = metrics.get("totalPages", 1)
    avg_ms = metrics.get("avgPageDurationMs", 0)
    ppm = metrics.get("ppm", 0)
    concurrency = metrics.get("concurrency", 1)
    vram_profile = metrics.get("vramProfile", "auto")
    phases: dict[str, float] = metrics.get("phaseBreakdowns", {})

    total_phase_time = sum(phases.values()) or 1.0
    phase_percentages = {
        k: round((v / total_phase_time) * 100, 1) for k, v in phases.items()
    }

    # Find dominant bottleneck
    sorted_phases = sorted(phases.items(), key=lambda x: x[1], reverse=True)
    top_phase, top_ms = sorted_phases[0] if sorted_phases else ("unknown", 0)
    top_pct = phase_percentages.get(top_phase, 0.0)

    bottleneck_analysis = []
    recommendations = []
    recommended_patch: dict[str, Any] = {}

    # 1. Bottleneck analysis
    phase_names_cn = {
        "preprocessing": "预处理",
        "detection": "文本检测",
        "ocr": "文字识别 (OCR)",
        "text_merge": "文本合并",
        "translation": "翻译 (API/本地)",
        "mask": "掩码生成",
        "inpainting": "图像消除 (Inpainting)",
        "rendering": "排版渲染",
    }
    phase_names_en = {
        "preprocessing": "Preprocessing",
        "detection": "Text Detection",
        "ocr": "OCR",
        "text_merge": "Text Merge",
        "translation": "Translation (API/Local)",
        "mask": "Mask Generation",
        "inpainting": "Inpainting",
        "rendering": "Rendering",
    }
    top_name = (phase_names_en if is_en else phase_names_cn).get(top_phase, top_phase)

    if is_en:
        bottleneck_analysis.append(
            f"**Primary Bottleneck**: **{top_name}** (avg ~{top_ms:.0f}ms/page, **{top_pct}%** of total pipeline time)."
        )
    else:
        bottleneck_analysis.append(
            f"**主要耗时瓶颈**：**{top_name}**（单页平均耗时约 {top_ms:.0f}ms，占总流程的 **{top_pct}%**）。"
        )

    if top_phase == "translation":
        if is_en:
            bottleneck_analysis.append(
                "Translation dominates runtime, mainly governed by cloud API network RTT and LLM token generation speed."
            )
            if concurrency <= 1:
                recommendations.append(
                    "- **Increase Concurrency**: Current concurrency is 1. Because GPU inference is serialized by a lock, network API translation can safely overlap — raising concurrency to `2` or `3` significantly improves chapter throughput."
                )
                recommended_patch["maxConcurrency"] = 2
            recommendations.append(
                "- **Choose a Low-Latency Model**: For cloud LLMs, prefer fast lightweight models (such as `gemini-flash-lite-latest`, `gpt-4o-mini`, or Groq) for much faster time-to-first-token."
            )
        else:
            bottleneck_analysis.append(
                "翻译环节占据大部分时间，主要受制于云端 API 的网络 RTT 延迟与大模型生成速度。"
            )
            if concurrency <= 1:
                recommendations.append(
                    "- **适当增加并发数**：当前并发仅为 1。由于后端具备 GPU 互斥锁，网络 API 翻译阶段支持安全并行，建议将并发调整为 `2` 或 `3`，可大幅提升整本吞吐率。"
                )
                recommended_patch["maxConcurrency"] = 2
            recommendations.append(
                "- **选用高响应模型**：若使用云端大模型，推荐选用轻量极速模型（如 `gemini-flash-lite-latest`、`gpt-4o-mini` 或 Groq），其首字输出速度远优于重型模型。"
            )

    elif top_phase in ("inpainting", "detection", "ocr"):
        if is_en:
            bottleneck_analysis.append(
                f"Local GPU/CPU inference ({top_name}) dominates runtime, mainly bounded by hardware compute and model size."
            )
            if not system_info.get("cudaAvailable"):
                bottleneck_analysis.append(
                    "⚠️ **No CUDA GPU detected** — currently running on CPU, which is significantly slower than GPU acceleration."
                )
                recommendations.append(
                    "- **Check CUDA Setup**: If you have a dedicated NVIDIA GPU, ensure compatible drivers and CUDA support are installed."
                )
        else:
            bottleneck_analysis.append(
                f"本地 GPU/CPU 推理环节（{top_name}）占据主导地位，主要取决于硬件显卡算力与模型尺寸。"
            )
            if not system_info.get("cudaAvailable"):
                bottleneck_analysis.append(
                    "⚠️ **未检测到可用 CUDA 显卡**，当前处于纯 CPU 推理模式，速度明显慢于 GPU。"
                )
                recommendations.append(
                    "- **检查 CUDA 环境**：若有 NVIDIA 独立显卡，请确保安装了合适的驱动及 CUDA 支持。"
                )

    # 2. VRAM & Hardware checks
    cuda_available = system_info.get("cudaAvailable", False)
    vram_bytes = system_info.get("vramTotalBytes") or 0
    vram_gb = vram_bytes / (1024**3) if vram_bytes else 0

    if cuda_available and vram_gb > 0:
        if vram_gb < 6.5:
            # Low VRAM device (e.g. 4GB / 6GB)
            if vram_profile != "low" or concurrency > 2:
                if is_en:
                    recommendations.append(
                        f"- **VRAM OOM Protection**: Detected {vram_gb:.1f}GB VRAM. Enable **Low-VRAM Mode** and keep concurrency at `1`–`2` to prevent CUDA OOM crashes on large pages."
                    )
                else:
                    recommendations.append(
                        f"- **显存防崩溃保护**：当前显卡显存为 {vram_gb:.1f}GB，建议开启 **Low-VRAM 模式**，并将并发保持在 `1` ~ `2`，防止大图或长卷出现 CUDA OOM 闪退。"
                    )
                recommended_patch["vramProfile"] = "low"
                recommended_patch["maxConcurrency"] = min(concurrency, 2)
            else:
                if is_en:
                    recommendations.append(
                        f"- **Healthy VRAM Configuration**: Low-VRAM protection is active for {vram_gb:.1f}GB VRAM and running stably."
                    )
                else:
                    recommendations.append(
                        f"- **显存配置健康**：当前显存 ({vram_gb:.1f}GB) 已开启保护模式，运行稳定。"
                    )
        elif vram_gb >= 8.0:
            if concurrency < 2:
                if is_en:
                    recommendations.append(
                        f"- **Utilize Available VRAM**: Your GPU has ample VRAM ({vram_gb:.1f}GB). Try **concurrency = 2** or **3** to overlap local inference with translation."
                    )
                else:
                    recommendations.append(
                        f"- **释放显卡潜能**：当前显卡显存充裕 ({vram_gb:.1f}GB)，推荐尝试 **并发 = 2** 或 **3**，利用流水线重叠机制加速翻译。"
                    )
                recommended_patch["maxConcurrency"] = 2

    # 3. Overall throughput summary
    if is_en:
        if ppm > 0:
            summary_text = (
                f"Benchmarked **{total_pages}** pages with an average of **{avg_ms / 1000:.2f}s/page**, "
                f"achieving an estimated throughput of **{ppm:.1f} pages/min (PPM)**."
            )
        else:
            summary_text = f"Benchmarked **{total_pages}** pages with an average of **{avg_ms / 1000:.2f}s/page**."

        report_markdown = f"""### 📊 Benchmark & Performance Diagnostic Report

{summary_text}

#### 🔍 Bottleneck Breakdown
{chr(10).join(bottleneck_analysis)}

#### 💡 Tuning Recommendations
{chr(10).join(recommendations) if recommendations else "- Your current settings match your hardware well with no obvious bottlenecks."}
"""
    else:
        if ppm > 0:
            summary_text = (
                f"本次基准共评测 **{total_pages}** 页，平均处理单页耗时 **{avg_ms / 1000:.2f} 秒**，"
                f"全流程理论吞吐能力约为 **{ppm:.1f} 页/分钟**。"
            )
        else:
            summary_text = f"本次评测共 **{total_pages}** 页，单页平均耗时 **{avg_ms / 1000:.2f} 秒**。"

        report_markdown = f"""### 📊 基准测速与性能诊断报告

{summary_text}

#### 🔍 瓶颈与性能拆解
{chr(10).join(bottleneck_analysis)}

#### 💡 专家调优建议
{chr(10).join(recommendations) if recommendations else "- 当前各项配置与硬件匹配良好，暂无明显瓶颈。"}
"""

    return {
        "status": "success",
        "provider": "heuristic",
        "report": report_markdown.strip(),
        "recommendedPatch": recommended_patch,
    }


def _heuristic_fallback(
    metrics: dict[str, Any],
    system_info: dict[str, Any],
    reason: str,
    locale: str | None = None,
) -> dict[str, Any]:
    """Return the heuristic report while recording why the cloud model was skipped.

    The reason is both reported structurally (so the UI can show it) and appended
    to the report, because a silent downgrade looks identical to a real one.
    """
    report = generate_heuristic_diagnosis(metrics, system_info, locale=locale)
    report["provider"] = "heuristic"
    report["fallbackReason"] = reason
    if _is_english(locale):
        report["report"] += f"\n\n> ℹ️ *Note: {reason}; used built-in heuristic diagnostics.*"
    else:
        report["report"] += f"\n\n> ℹ️ *注：{reason}，已使用内置启发式诊断。*"
    return report


async def generate_ai_diagnosis(
    metrics: dict[str, Any],
    credential_vault: CredentialVault | None = None,
    credential_handle: str | None = None,
    translator_key: str | None = None,
    system_info: dict[str, Any] | None = None,
    locale: str | None = None,
) -> dict[str, Any]:
    """Use configured LLM to generate deep AI diagnostics, falling back to heuristics."""
    if system_info is None:
        system_info = get_system_info()

    is_en = _is_english(locale)
    provider = str(translator_key or "").strip().lower()
    is_external_cli = provider == "antigravity"

    # External CLI providers use their own local session; cloud API providers require a mounted key.
    if not provider:
        return _heuristic_fallback(
            metrics,
            system_info,
            "No usable cloud credential was provided; skipped LLM diagnostics"
            if is_en
            else "未提供可用的云端凭据，跳过了大模型诊断",
            locale=locale,
        )
    if not is_external_cli and (not credential_vault or not credential_handle):
        return _heuristic_fallback(
            metrics,
            system_info,
            "No usable cloud credential was provided; skipped LLM diagnostics"
            if is_en
            else "未提供可用的云端凭据，跳过了大模型诊断",
            locale=locale,
        )

    llm_providers = {"openai", "chatgpt", "gemini", "deepseek", "groq", "custom_openai", "antigravity"}
    if provider not in llm_providers:
        return _heuristic_fallback(
            metrics,
            system_info,
            f"Provider '{provider}' does not support LLM diagnostics"
            if is_en
            else f"引擎 '{provider}' 不提供大模型诊断能力",
            locale=locale,
        )

    credential = None
    if not is_external_cli:
        assert credential_vault is not None
        try:
            credential = credential_vault.resolve(credential_handle, provider)
        except Exception as error:
            diag = credential_vault.diagnostic(error)
            return _heuristic_fallback(
                metrics,
                system_info,
                f"Credential unavailable ({diag})" if is_en else f"凭据不可用（{diag}）",
                locale=locale,
            )

        if not credential or not credential.secret:
            return _heuristic_fallback(
                metrics,
                system_info,
                "Credential is empty; cannot call cloud model" if is_en else "凭据为空，无法调用云端模型",
                locale=locale,
            )

    # Formulate structured prompt
    heuristic = generate_heuristic_diagnosis(metrics, system_info, locale=locale)
    phases = metrics.get("phaseBreakdowns", {})

    if is_en:
        prompt = f"""You are a senior systems performance and architecture advisor for Manga Image Translator.
Given the user's hardware profile and benchmark metrics below, write a concise, actionable Markdown performance and quality diagnostic report in English.

[System & Hardware]
- OS: {system_info.get('os')} ({system_info.get('arch')})
- CUDA Acceleration: {'Available' if system_info.get('cudaAvailable') else 'Unavailable / CPU'}
- GPU: {system_info.get('cudaDeviceName') or 'None'}
- Total VRAM: {system_info.get('vramTotalFormatted') or 'None'}

[Benchmark Metrics]
- Pages Benchmarked: {metrics.get('totalPages')}
- Avg Page Duration: {metrics.get('avgPageDurationMs', 0):.0f} ms
- Throughput: {metrics.get('ppm', 0):.1f} pages/min (PPM)
- Concurrency: {metrics.get('concurrency')}
- VRAM Profile: {metrics.get('vramProfile')}
- Translator & Model: {metrics.get('translator')} ({metrics.get('model', 'default')})
- Average Stage Timings:
{chr(10).join(f"  * {k}: {v:.0f} ms" for k, v in phases.items())}

[Respond strictly in concise English Markdown using these 4 sections (no extra preamble)]
1. ### ⚡ Performance Snapshot (one-line summary of throughput level and responsiveness)
2. ### 🎯 Bottleneck Root Cause (compare local GPU compute vs. cloud LLM network/generation latency)
3. ### 🛠️ Concurrency, VRAM & Model Recommendations (practical tuning advice with concrete settings)
4. ### 💡 Prompt & Typesetting Quality Tips
"""
    else:
        prompt = f"""你是一名专业的漫画自动化翻译引擎（Manga Image Translator）系统调优与架构专家。
根据用户提供的系统硬件信息、基准评测运行指标，请输出一份精炼、专业、指导性极强的 Markdown 性能与质量诊断报告。

【系统与硬件指标】
- 操作系统: {system_info.get('os')} ({system_info.get('arch')})
- CUDA 加速: {'可用' if system_info.get('cudaAvailable') else '不可用/CPU'}
- GPU 显卡: {system_info.get('cudaDeviceName') or 'None'}
- 显存总量: {system_info.get('vramTotalFormatted') or 'None'}

【本次基准测试指标】
- 评测页数: {metrics.get('totalPages')} 页
- 平均单页耗时: {metrics.get('avgPageDurationMs', 0):.0f} ms
- 整体吞吐量: {metrics.get('ppm', 0):.1f} 页/分钟 (PPM)
- 当前并发设置: {metrics.get('concurrency')}
- 显存配置模式: {metrics.get('vramProfile')}
- 翻译引擎与模型: {metrics.get('translator')} ({metrics.get('model', 'default')})
- 各阶段平均耗时分布:
{chr(10).join(f"  * {k}: {v:.0f} ms" for k, v in phases.items())}

【请按以下结构输出 Markdown 诊断（不要输出多余解释，保持极具说服力的专业语气）】
1. ### ⚡ 核心性能表现速览（一句话提炼吞吐量水平与体验等级）
2. ### 🎯 核心耗时瓶颈深度归因（分析 GPU 本地算力 vs 网络 LLM 延迟的比重与原因）
3. ### 🛠️ 针对性优化与并发调优建议（给出最具性价比的并发数、显存模式或模型选型建议）
4. ### 💡 提示词与排版质量建议
"""

    system_instruction = (
        "You are a professional system performance advisor for a manga translation engine. Respond in concise English Markdown."
        if is_en
        else "You are a professional system performance advisor for a manga translation engine."
    )

    try:
        ai_response_text = ""
        # Route to corresponding API call using client
        if provider in ("openai", "chatgpt", "deepseek", "groq", "custom_openai"):
            import openai

            base_url = metrics.get("apiBase")
            model_name = metrics.get("model") or "gpt-4o-mini"
            if provider == "deepseek":
                base_url = "https://api.deepseek.com"
                from manga_translator.translators.keys import deepseek_model_id
                model_name = deepseek_model_id(metrics.get("model"))
            elif provider == "groq":
                base_url = "https://api.groq.com/openai/v1"
                model_name = metrics.get("model") or "llama-3.3-70b-versatile"
            elif provider == "custom_openai":
                base_url = (
                    metrics.get("apiBase")
                    or os.getenv("CUSTOM_OPENAI_API_BASE")
                    or "http://localhost:11434/v1"
                )

            async with openai.AsyncOpenAI(api_key=credential.secret, base_url=base_url, timeout=20.0) as client:
                chat_completion = await client.chat.completions.create(
                    model=model_name,
                    messages=[
                        {"role": "system", "content": system_instruction},
                        {"role": "user", "content": prompt},
                    ],
                    temperature=0.3,
                )
                ai_response_text = chat_completion.choices[0].message.content or ""

        elif provider == "gemini":
            from google import genai

            assert credential is not None
            model_name = metrics.get("model") or "gemini-flash-lite-latest"
            with genai.Client(api_key=credential.secret) as client:
                async with client.aio as aio:
                    response = await aio.models.generate_content(
                        model=model_name,
                        contents=prompt,
                    )
                    ai_response_text = response.text or ""

        elif provider == "antigravity":
            from manga_translator.translators.antigravity_runtime import get_antigravity_pool
            from manga_translator.translators.keys import ANTIGRAVITY_MODEL

            model_name = str(metrics.get("model") or ANTIGRAVITY_MODEL or "gemini-helium-low").strip()
            result, _ = await get_antigravity_pool().run_turn(
                model=model_name,
                system_prompt=f"{system_instruction} Respond in concise Markdown." if not is_en else system_instruction,
                prompt=prompt,
                timeout=35.0,
            )
            ai_response_text = result.text or ""

        if ai_response_text.strip():
            return {
                "status": "success",
                "provider": "ai",
                "report": ai_response_text.strip(),
                "recommendedPatch": heuristic.get("recommendedPatch", {}),
            }
    except Exception as exc:
        # If AI call errors (network, auth, timeout), seamlessly fallback to heuristics with notice
        from server.redaction import redact
        message = credential_vault.diagnostic(exc) if credential_vault is not None else redact(str(exc) or type(exc).__name__)
        heuristic["aiError"] = message
        if is_en:
            heuristic["fallbackReason"] = f"Cloud model call failed ({message})"
            heuristic["report"] += "\n\n> ℹ️ *Note: Cloud LLM diagnostics failed due to a network or API error; fell back to built-in heuristic diagnostics.*"
        else:
            heuristic["fallbackReason"] = f"云端模型调用失败（{message}）"
            heuristic["report"] += "\n\n> ℹ️ *注：云端大模型诊断由于网络或接口原因未响应，已自动切换为内置专家启发式诊断。*"
        return heuristic

    return heuristic
