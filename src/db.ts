// Keeps the feed in this browser, using its built-in database (IndexedDB).

import type { Repo } from './github.ts';
import type { Meta, PersonRecord } from './store.ts';

export interface Changes {
  people?: PersonRecord[];
  repos?: Repo[];
  meta?: Meta;
  removePeople?: string[];
  removeRepos?: string[];
}

export interface Database {
  load(): Promise<{ people: PersonRecord[]; repos: Repo[]; meta: Meta | undefined }>;
  save(changes: Changes): Promise<void>;
  clear(): Promise<void>;
}

const STORES = ['people', 'repos', 'meta'] as const;

const result = <T>(request: IDBRequest<T>) =>
  new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

const finished = (transaction: IDBTransaction) =>
  new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = transaction.onerror = () =>
      reject(new Error(`This browser could not save the feed (${transaction.error?.message ?? 'unknown reason'}).`));
  });

export async function openDatabase(name = 'circle-feed'): Promise<Database> {
  const request = indexedDB.open(name, 1);
  request.onupgradeneeded = () => {
    request.result.createObjectStore('people', { keyPath: 'key' });
    request.result.createObjectStore('repos', { keyPath: 'id' });
    request.result.createObjectStore('meta');
  };
  const db = await result(request);

  return {
    async load() {
      const t = db.transaction(STORES);
      const [people, repos, meta] = await Promise.all([
        result<PersonRecord[]>(t.objectStore('people').getAll()),
        result<Repo[]>(t.objectStore('repos').getAll()),
        result<Meta | undefined>(t.objectStore('meta').get('meta')),
      ]);
      return { people, repos, meta };
    },

    async save({ people = [], repos = [], meta, removePeople = [], removeRepos = [] }) {
      const t = db.transaction(STORES, 'readwrite');
      const done = finished(t);
      for (const person of people) t.objectStore('people').put(person);
      for (const repo of repos) t.objectStore('repos').put(repo);
      for (const key of removePeople) t.objectStore('people').delete(key);
      for (const id of removeRepos) t.objectStore('repos').delete(id);
      if (meta) t.objectStore('meta').put(meta, 'meta');
      await done;
    },

    async clear() {
      const t = db.transaction(STORES, 'readwrite');
      const done = finished(t);
      for (const store of STORES) t.objectStore(store).clear();
      await done;
    },
  };
}
