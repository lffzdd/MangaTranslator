import type { FinishedImage, ComicProject, ProjectVolume, ComicProjectPage } from "@/types";

import type { ReadyBackend } from "@/api/client";

import {

  fetchPageBlob,

  fetchPageThumbnail,

  getProject as getEngineProject,

  listProjectPages as listEnginePages,

  listProjects as listEngineProjects,

  listVolumes as listEngineVolumes,

  mapWithConcurrency,

  patchPage as patchEnginePage,

  putProject as putEngineProject,

  putVolume as putEngineVolume,

  removePage as removeEnginePage,

  removeProject as removeEngineProject,

  removeVolume as removeEngineVolume,

  uploadPage as uploadEnginePage,

} from "@/api/client";



let engineBackend: ReadyBackend | null = null;



export function configureEngineRepository(backend: ReadyBackend): void {

  const unchanged =
    engineBackend?.baseUrl === backend.baseUrl &&
    engineBackend?.nonce === backend.nonce;

  engineBackend = backend;

  if (!unchanged) {
    window.dispatchEvent(new Event("manga-engine-repository-ready"));
  }

}

export function isEngineRepositoryConfigured(): boolean {
  return Boolean(engineBackend);
}



export type RepositoryReadOptions = {
  source?: "auto" | "indexeddb";
  includeThumbnails?: boolean;
};

export async function loadProjectPageResultThumbnailDB(pageId: string): Promise<Blob | null> {
  if (engineBackend) {
    try {
      return await fetchPageThumbnail(engineBackend, pageId, "result");
    } catch {
      return null;
    }
  }
  return loadProjectPageResultBlobDB(pageId);
}

export async function loadProjectPageOriginalThumbnailDB(pageId: string): Promise<Blob | null> {
  if (engineBackend) {
    try {
      return await fetchPageThumbnail(engineBackend, pageId, "original");
    } catch {
      return null;
    }
  }
  return loadProjectPageOriginalBlobDB(pageId);
}



function shouldUseEngine(options?: RepositoryReadOptions): boolean {

  return Boolean(engineBackend) && options?.source !== "indexeddb";

}



const DB_NAME = "manga_translator_db";

const DB_VERSION = 4;



const STORE_FINISHED = "finished_images";

const STORE_PROJECTS = "projects";

const STORE_VOLUMES = "project_volumes";

const STORE_PAGES = "project_pages";

const STORE_ORIGINALS = "project_page_originals";



let _dbPromise: Promise<IDBDatabase> | null = null;



function openDB(): Promise<IDBDatabase> {

  if (_dbPromise) return _dbPromise;

  _dbPromise = new Promise((resolve, reject) => {

    if (typeof window === "undefined" || !window.indexedDB) {

      _dbPromise = null;

      return reject(new Error("IndexedDB is not supported in this environment"));

    }



    const request = indexedDB.open(DB_NAME, DB_VERSION);



    request.onupgradeneeded = (event) => {

      const db = request.result;



      // 1. Finished images gallery store

      if (!db.objectStoreNames.contains(STORE_FINISHED)) {

        const store = db.createObjectStore(STORE_FINISHED, { keyPath: "id" });

        store.createIndex("finishedAt", "finishedAt", { unique: false });

      }



      // 2. Multi-project / Book metadata store

      if (!db.objectStoreNames.contains(STORE_PROJECTS)) {

        const projStore = db.createObjectStore(STORE_PROJECTS, { keyPath: "id" });

        projStore.createIndex("updatedAt", "updatedAt", { unique: false });

      }



      // 3. Project Volumes / Chapters store

      if (!db.objectStoreNames.contains(STORE_VOLUMES)) {

        const volStore = db.createObjectStore(STORE_VOLUMES, { keyPath: "id" });

        volStore.createIndex("projectId", "projectId", { unique: false });

        volStore.createIndex("order", "order", { unique: false });

      }



      // 4. Project pages store with original & translated Blobs

      let pageStore: IDBObjectStore;

      if (!db.objectStoreNames.contains(STORE_PAGES)) {

        pageStore = db.createObjectStore(STORE_PAGES, { keyPath: "id" });

      } else {

        pageStore = request.transaction!.objectStore(STORE_PAGES);

      }



      if (!pageStore.indexNames.contains("projectId")) {

        pageStore.createIndex("projectId", "projectId", { unique: false });

      }

      if (!pageStore.indexNames.contains("volumeId")) {

        pageStore.createIndex("volumeId", "volumeId", { unique: false });

      }

      if (!pageStore.indexNames.contains("volume_page")) {

        pageStore.createIndex("volume_page", ["volumeId", "pageIndex"], { unique: false });

      }



      // 5. Dedicated immutable original blobs store (WebKit IDB in-place mutation bug fix)

      let origStore: IDBObjectStore;

      if (!db.objectStoreNames.contains(STORE_ORIGINALS)) {

        origStore = db.createObjectStore(STORE_ORIGINALS, { keyPath: "id" });

      } else {

        origStore = request.transaction!.objectStore(STORE_ORIGINALS);

      }



      if (event.oldVersion < 4 && pageStore && origStore) {

        const cursorReq = pageStore.openCursor();

        cursorReq.onsuccess = () => {

          const cursor = cursorReq.result;

          if (cursor) {

            const page = cursor.value;

            if (page && page.id && page.originalBlob) {

              origStore.put({ id: page.id, blob: page.originalBlob });

            }

            cursor.continue();

          }

        };

      }

    };



    request.onsuccess = () => resolve(request.result);

    request.onerror = () => {

      _dbPromise = null;

      reject(request.error);

    };

  });

  return _dbPromise;

}



// ==========================================

// Project (Top-level Series/Manga) Operations

// ==========================================



export async function saveProjectDB(project: ComicProject): Promise<void> {

  if (engineBackend) return putEngineProject(engineBackend, project);

  try {

    const db = await openDB();

    return new Promise((resolve, reject) => {

      const tx = db.transaction(STORE_PROJECTS, "readwrite");

      const store = tx.objectStore(STORE_PROJECTS);

      const request = store.put(project);

      request.onsuccess = () => resolve();

      request.onerror = () => reject(request.error);

    });

  } catch (error) {

    console.warn("Failed to save project to IndexedDB:", error);

  }

}



export async function loadAllProjectsDB(options?: RepositoryReadOptions): Promise<ComicProject[]> {

  if (shouldUseEngine(options)) return listEngineProjects(engineBackend!);

  try {

    const db = await openDB();

    return new Promise((resolve, reject) => {

      const tx = db.transaction(STORE_PROJECTS, "readonly");

      const store = tx.objectStore(STORE_PROJECTS);

      const request = store.getAll();



      request.onsuccess = () => {

        const rawList = (request.result || []) as ComicProject[];

        const sorted = rawList.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));

        resolve(sorted);

      };

      request.onerror = () => reject(request.error);

    });

  } catch (error) {

    console.warn("Failed to load projects from IndexedDB:", error);

    return [];

  }

}



export async function loadProjectByIdDB(projectId: string): Promise<ComicProject | null> {

  if (engineBackend) return getEngineProject(engineBackend, projectId);

  try {

    const db = await openDB();

    return new Promise((resolve, reject) => {

      const tx = db.transaction(STORE_PROJECTS, "readonly");

      const store = tx.objectStore(STORE_PROJECTS);

      const request = store.get(projectId);

      request.onsuccess = () => resolve(request.result || null);

      request.onerror = () => reject(request.error);

    });

  } catch (error) {

    console.warn(`Failed to load project ${projectId}:`, error);

    return null;

  }

}



export async function deleteProjectDB(projectId: string): Promise<void> {

  if (engineBackend) return removeEngineProject(engineBackend, projectId);

  try {

    const db = await openDB();

    // 1. Delete project metadata

    await new Promise<void>((resolve, reject) => {

      const tx = db.transaction(STORE_PROJECTS, "readwrite");

      const store = tx.objectStore(STORE_PROJECTS);

      const request = store.delete(projectId);

      request.onsuccess = () => resolve();

      request.onerror = () => reject(request.error);

    });

    // 2. Cascade delete all volumes

    await deleteVolumesByProjectDB(projectId);

    // 3. Cascade delete all pages

    await deleteProjectPagesByProjectDB(projectId);

  } catch (error) {

    console.warn(`Failed to delete project ${projectId} from IndexedDB:`, error);

  }

}



// ==========================================

// Project Volume (Chapters / Books) Operations

// ==========================================



export async function saveVolumeDB(volume: ProjectVolume): Promise<void> {

  if (engineBackend) return putEngineVolume(engineBackend, volume);

  try {

    const db = await openDB();

    return new Promise((resolve, reject) => {

      const tx = db.transaction(STORE_VOLUMES, "readwrite");

      const store = tx.objectStore(STORE_VOLUMES);

      const request = store.put(volume);

      request.onsuccess = () => resolve();

      request.onerror = () => reject(request.error);

    });

  } catch (error) {

    console.warn("Failed to save volume to IndexedDB:", error);

  }

}



export async function saveVolumesBatchDB(volumes: ProjectVolume[]): Promise<void> {

  if (!volumes.length) return;

  if (engineBackend) {

    await Promise.all(volumes.map((volume) => putEngineVolume(engineBackend!, volume)));

    return;

  }

  try {

    const db = await openDB();

    return new Promise((resolve, reject) => {

      const tx = db.transaction(STORE_VOLUMES, "readwrite");

      const store = tx.objectStore(STORE_VOLUMES);

      for (const vol of volumes) {

        store.put(vol);

      }

      tx.oncomplete = () => resolve();

      tx.onerror = () => reject(tx.error);

    });

  } catch (error) {

    console.warn("Failed to save volumes batch to IndexedDB:", error);

  }

}



export async function loadVolumesByProjectDB(projectId: string, options?: RepositoryReadOptions): Promise<ProjectVolume[]> {

  if (shouldUseEngine(options)) return listEngineVolumes(engineBackend!, projectId);

  try {

    const db = await openDB();

    return new Promise((resolve, reject) => {

      const tx = db.transaction(STORE_VOLUMES, "readonly");

      const store = tx.objectStore(STORE_VOLUMES);

      const index = store.index("projectId");

      const request = index.getAll(IDBKeyRange.only(projectId));



      request.onsuccess = () => {

        const list = (request.result || []) as ProjectVolume[];

        list.sort((a, b) => a.order - b.order);

        resolve(list);

      };

      request.onerror = () => reject(request.error);

    });

  } catch (error) {

    console.warn(`Failed to load volumes for project ${projectId}:`, error);

    return [];

  }

}



export async function deleteVolumeDB(volumeId: string): Promise<void> {

  if (engineBackend) return removeEngineVolume(engineBackend, volumeId);

  try {

    const db = await openDB();

    // 1. Delete volume record

    await new Promise<void>((resolve, reject) => {

      const tx = db.transaction(STORE_VOLUMES, "readwrite");

      const store = tx.objectStore(STORE_VOLUMES);

      const request = store.delete(volumeId);

      request.onsuccess = () => resolve();

      request.onerror = () => reject(request.error);

    });

    // 2. Cascade delete pages in this volume

    await deleteProjectPagesByVolumeDB(volumeId);

  } catch (error) {

    console.warn(`Failed to delete volume ${volumeId}:`, error);

  }

}



export async function deleteVolumesByProjectDB(projectId: string): Promise<void> {

  try {

    const db = await openDB();

    return new Promise((resolve, reject) => {

      const tx = db.transaction(STORE_VOLUMES, "readwrite");

      const store = tx.objectStore(STORE_VOLUMES);

      const index = store.index("projectId");

      const req = index.openKeyCursor(IDBKeyRange.only(projectId));



      req.onsuccess = () => {

        const cursor = req.result;

        if (cursor) {

          store.delete(cursor.primaryKey);

          cursor.continue();

        } else {

          resolve();

        }

      };

      req.onerror = () => reject(req.error);

    });

  } catch (error) {

    console.warn(`Failed to delete volumes for project ${projectId}:`, error);

  }

}



// ==========================================

// Project Page Store Operations

// ==========================================



export async function saveProjectPagesBatchDB(pages: ComicProjectPage[]): Promise<void> {

  if (!pages.length) return;

  if (engineBackend) {

    const targetBackend = engineBackend;
    await mapWithConcurrency(pages, 4, (page) => {

      const { originalBlob, resultBlob, ...metadata } = page;

      return uploadEnginePage(targetBackend, metadata, originalBlob || new Blob([]), resultBlob);

    });

    return;

  }

  try {

    const db = await openDB();

    return new Promise((resolve, reject) => {

      const tx = db.transaction([STORE_PAGES, STORE_ORIGINALS], "readwrite");

      const pageStore = tx.objectStore(STORE_PAGES);

      const origStore = tx.objectStore(STORE_ORIGINALS);



      for (const page of pages) {

        if (page.originalBlob) {

          origStore.put({ id: page.id, blob: page.originalBlob });

        }

        const { originalBlob: _originalBlob, ...metadata } = page;

        pageStore.put(metadata);

      }



      tx.oncomplete = () => resolve();

      tx.onerror = () => reject(tx.error);

    });

  } catch (error) {

    console.warn("Failed to batch save project pages to IndexedDB:", error);

  }

}



export async function loadProjectPageResultBlobDB(pageId: string): Promise<Blob | null> {

  if (engineBackend) {

    try { return await fetchPageBlob(engineBackend, pageId, "result"); } catch { return null; }

  }

  try {

    const db = await openDB();

    return new Promise((resolve) => {

      const tx = db.transaction([STORE_PAGES], "readonly");

      const pageStore = tx.objectStore(STORE_PAGES);

      const req = pageStore.get(pageId);

      req.onsuccess = () => resolve(req.result?.resultBlob || null);

      req.onerror = () => resolve(null);

    });

  } catch {

    return null;

  }

}



export async function loadProjectPageOriginalBlobDB(pageId: string): Promise<Blob | null> {

  if (engineBackend) {

    try { return await fetchPageBlob(engineBackend, pageId, "original"); } catch { return null; }

  }

  try {

    const db = await openDB();

    return new Promise((resolve) => {

      const tx = db.transaction([STORE_ORIGINALS, STORE_PAGES], "readonly");

      const origStore = tx.objectStore(STORE_ORIGINALS);

      const req = origStore.get(pageId);

      req.onsuccess = () => {

        if (req.result?.blob) {

          resolve(req.result.blob);

          return;

        }

        // Fallback to STORE_PAGES for legacy records

        const pageStore = tx.objectStore(STORE_PAGES);

        const pageReq = pageStore.get(pageId);

        pageReq.onsuccess = () => {

          resolve(pageReq.result?.originalBlob || null);

        };

        pageReq.onerror = () => resolve(null);

      };

      req.onerror = () => resolve(null);

    });

  } catch {

    return null;

  }

}



export async function loadProjectPagesDB(

  projectId: string,

  volumeId?: string,

  options?: RepositoryReadOptions

): Promise<ComicProjectPage[]> {

  if (shouldUseEngine(options)) {
    return listEnginePages(engineBackend!, projectId, volumeId, {
      includeThumbnails: options?.includeThumbnails,
    });
  }

  try {

    const db = await openDB();

    return new Promise((resolve, reject) => {

      const tx = db.transaction([STORE_PAGES, STORE_ORIGINALS], "readonly");

      const store = tx.objectStore(STORE_PAGES);

      const origStore = tx.objectStore(STORE_ORIGINALS);



      let request: IDBRequest<ComicProjectPage[]>;

      if (volumeId) {

        const index = store.index("volumeId");

        request = index.getAll(IDBKeyRange.only(volumeId));

      } else {

        const index = store.index("projectId");

        request = index.getAll(IDBKeyRange.only(projectId));

      }



      request.onsuccess = () => {

        const list = (request.result || []) as ComicProjectPage[];

        const origGetAll = origStore.getAll();

        origGetAll.onsuccess = () => {

          const origList = (origGetAll.result || []) as Array<{ id: string; blob: Blob }>;

          const origMap = new Map(origList.map((o) => [o.id, o.blob]));



          for (const page of list) {

            const separateBlob = origMap.get(page.id);

            if (separateBlob) {

              page.originalBlob = separateBlob;

            }

          }



          if (volumeId) {

            list.sort((a, b) => a.pageIndex - b.pageIndex);

          } else {

            list.sort((a, b) => a.globalOrder - b.globalOrder || a.pageIndex - b.pageIndex);

          }

          resolve(list);

        };

        origGetAll.onerror = () => {

          if (volumeId) {

            list.sort((a, b) => a.pageIndex - b.pageIndex);

          } else {

            list.sort((a, b) => a.globalOrder - b.globalOrder || a.pageIndex - b.pageIndex);

          }

          resolve(list);

        };

      };

      request.onerror = () => reject(request.error);

    });

  } catch (error) {

    console.warn(`Failed to load pages for project ${projectId}:`, error);

    return [];

  }

}



/**

 * Rebuild denormalized project and volume counters from their persisted pages.

 * Pages are the source of truth, so this also repairs counters written by an

 * interrupted import or by multiple translations finishing at the same time.

 */

export async function syncProjectStatsDB(projectId: string): Promise<ComicProject | null> {

  if (engineBackend) return getEngineProject(engineBackend, projectId);

  const project = await loadProjectByIdDB(projectId);

  if (!project) return null;



  const [volumes, pages] = await Promise.all([

    loadVolumesByProjectDB(projectId),

    loadProjectPagesDB(projectId),

  ]);

  const pageCountByVolume = new Map<string, number>();

  const finishedByVolume = new Map<string, number>();

  for (const page of pages) {

    pageCountByVolume.set(

      page.volumeId,

      (pageCountByVolume.get(page.volumeId) || 0) + 1

    );

    if (page.resultBlob instanceof Blob) {

      finishedByVolume.set(

        page.volumeId,

        (finishedByVolume.get(page.volumeId) || 0) + 1

      );

    }

  }



  const syncedVolumes = volumes.map((volume) => {

    const pageCount = pageCountByVolume.get(volume.id) || 0;

    const finishedCount = finishedByVolume.get(volume.id) || 0;

    return volume.pageCount === pageCount && volume.finishedCount === finishedCount

      ? volume

      : { ...volume, pageCount, finishedCount, updatedAt: Date.now() };

  });

  if (syncedVolumes.some((volume, index) => volume !== volumes[index])) {

    await saveVolumesBatchDB(syncedVolumes);

  }



  const finishedCount = pages.filter((page) => page.resultBlob instanceof Blob).length;

  if (

    project.volumeCount === volumes.length &&

    project.pageCount === pages.length &&

    project.finishedCount === finishedCount

  ) {

    return project;

  }



  const syncedProject: ComicProject = {

    ...project,

    volumeCount: volumes.length,

    pageCount: pages.length,

    finishedCount,

    updatedAt: Date.now(),

  };

  await saveProjectDB(syncedProject);

  return syncedProject;

}



export async function updateProjectPageDB(

  pageId: string,

  patch: Partial<ComicProjectPage>

): Promise<void> {

  if (engineBackend) {

    const { resultBlob, originalBlob: _originalBlob, ...fields } = patch;

    await patchEnginePage(engineBackend, pageId, fields, resultBlob);

    return;

  }

  try {

    const db = await openDB();

    return new Promise((resolve, reject) => {

      const tx = db.transaction([STORE_PAGES, STORE_ORIGINALS], "readwrite");

      const store = tx.objectStore(STORE_PAGES);

      const origStore = tx.objectStore(STORE_ORIGINALS);

      const getReq = store.get(pageId);



      getReq.onsuccess = () => {

        const current = getReq.result as ComicProjectPage | undefined;

        if (!current) {

          resolve();

          return;

        }



        if (patch.originalBlob) {

          origStore.put({ id: pageId, blob: patch.originalBlob });

        } else if (current.originalBlob) {

          origStore.put({ id: pageId, blob: current.originalBlob });

        }



        const updated: Record<string, unknown> = {

          ...current,

          ...patch,

          updatedAt: Date.now(),

        };



        // CRITICAL WEBKIT BUG FIX:

        // Delete originalBlob before re-saving page metadata in STORE_PAGES!

        // In WebKit / Safari, re-putting a WebKitBlob previously loaded from IndexedDB

        // serializes the temporary backing file path. During transaction commit, WebKit

        // moves the blob file to a new name, leaving the record pointing to a non-existent file.

        // The original blob is safely and permanently preserved in STORE_ORIGINALS.

        delete updated.originalBlob;



        const putReq = store.put(updated as unknown as ComicProjectPage);

        putReq.onsuccess = () => resolve();

        putReq.onerror = () => reject(putReq.error);

      };

      getReq.onerror = () => reject(getReq.error);

    });

  } catch (error) {

    console.warn(`Failed to update project page ${pageId}:`, error);

  }

}



export async function deleteProjectPageDB(pageId: string): Promise<void> {

  if (engineBackend) return removeEnginePage(engineBackend, pageId);

  try {

    const db = await openDB();

    return new Promise((resolve, reject) => {

      const tx = db.transaction([STORE_PAGES, STORE_ORIGINALS], "readwrite");

      tx.objectStore(STORE_PAGES).delete(pageId);

      tx.objectStore(STORE_ORIGINALS).delete(pageId);

      tx.oncomplete = () => resolve();

      tx.onerror = () => reject(tx.error);

    });

  } catch (error) {

    console.warn(`Failed to delete project page ${pageId}:`, error);

  }

}



export async function deleteProjectPagesByProjectDB(projectId: string): Promise<void> {

  try {

    const db = await openDB();

    return new Promise((resolve, reject) => {

      const tx = db.transaction([STORE_PAGES, STORE_ORIGINALS], "readwrite");

      const store = tx.objectStore(STORE_PAGES);

      const origStore = tx.objectStore(STORE_ORIGINALS);

      const index = store.index("projectId");

      const req = index.openKeyCursor(IDBKeyRange.only(projectId));



      req.onsuccess = () => {

        const cursor = req.result;

        if (cursor) {

          store.delete(cursor.primaryKey);

          origStore.delete(cursor.primaryKey);

          cursor.continue();

        } else {

          resolve();

        }

      };

      req.onerror = () => reject(req.error);

    });

  } catch (error) {

    console.warn(`Failed to delete pages for project ${projectId}:`, error);

  }

}



export async function deleteProjectPagesByVolumeDB(volumeId: string): Promise<void> {

  try {

    const db = await openDB();

    return new Promise((resolve, reject) => {

      const tx = db.transaction([STORE_PAGES, STORE_ORIGINALS], "readwrite");

      const store = tx.objectStore(STORE_PAGES);

      const origStore = tx.objectStore(STORE_ORIGINALS);

      const index = store.index("volumeId");

      const req = index.openKeyCursor(IDBKeyRange.only(volumeId));



      req.onsuccess = () => {

        const cursor = req.result;

        if (cursor) {

          store.delete(cursor.primaryKey);

          origStore.delete(cursor.primaryKey);

          cursor.continue();

        } else {

          resolve();

        }

      };

      req.onerror = () => reject(req.error);

    });

  } catch (error) {

    console.warn(`Failed to delete pages for volume ${volumeId}:`, error);

  }

}



// ==========================================

// Finished Images Gallery (Legacy & Snapshot)

// ==========================================



export async function saveFinishedImageDB(image: FinishedImage): Promise<void> {

  try {

    const db = await openDB();

    return new Promise((resolve, reject) => {

      const tx = db.transaction(STORE_FINISHED, "readwrite");

      const store = tx.objectStore(STORE_FINISHED);

      const request = store.put(image);



      request.onsuccess = () => resolve();

      request.onerror = () => reject(request.error);

    });

  } catch (error) {

    console.warn("Failed to save image to IndexedDB:", error);

  }

}



export async function loadFinishedImagesDB(): Promise<FinishedImage[]> {

  try {

    const db = await openDB();

    return new Promise((resolve, reject) => {

      const tx = db.transaction(STORE_FINISHED, "readonly");

      const store = tx.objectStore(STORE_FINISHED);

      const request = store.getAll();



      request.onsuccess = () => {

        const rawList = (request.result || []) as FinishedImage[];

        const validImages = rawList

          .filter((item) => item && item.id && item.result instanceof Blob)

          .map((item) => ({

            ...item,

            finishedAt: item.finishedAt instanceof Date ? item.finishedAt : new Date(item.finishedAt || Date.now()),

          }))

          .sort((a, b) => b.finishedAt.getTime() - a.finishedAt.getTime());



        resolve(validImages);

      };



      request.onerror = () => reject(request.error);

    });

  } catch (error) {

    console.warn("Failed to load images from IndexedDB:", error);

    return [];

  }

}



export async function deleteFinishedImageDB(id: string): Promise<void> {

  try {

    const db = await openDB();

    return new Promise((resolve, reject) => {

      const tx = db.transaction(STORE_FINISHED, "readwrite");

      const store = tx.objectStore(STORE_FINISHED);

      const request = store.delete(id);



      request.onsuccess = () => resolve();

      request.onerror = () => reject(request.error);

    });

  } catch (error) {

    console.warn("Failed to delete image from IndexedDB:", error);

  }

}



export async function clearFinishedImagesDB(): Promise<void> {

  try {

    const db = await openDB();

    return new Promise((resolve, reject) => {

      const tx = db.transaction(STORE_FINISHED, "readwrite");

      const store = tx.objectStore(STORE_FINISHED);

      const request = store.clear();



      request.onsuccess = () => resolve();

      request.onerror = () => reject(request.error);

    });

  } catch (error) {

    console.warn("Failed to clear images from IndexedDB:", error);

  }

}

