import { randomUUID } from "node:crypto";
import type { SqliteStore } from "../../src/storage.ts";
import { HttpError } from "../../src/types.ts";
import { sampleId, sampleProfile, type ProfileContent, type ProfileDetail, type ProfileEntry } from "./content.ts";

type ProfileRow = {
  id: string;
  draft: string;
  revision: number;
  published: string | null;
  published_revision: number | null;
  updated_at: string;
};

const sample: ProfileDetail = {
  id: sampleId,
  name: sampleProfile.name,
  headline: sampleProfile.headline,
  sample: true,
  status: "published",
  updatedAt: null,
  draft: sampleProfile,
  revision: 1,
  published: sampleProfile,
  publishedRevision: 1,
};

function detail(row: ProfileRow): ProfileDetail {
  const draft: ProfileContent = JSON.parse(row.draft);
  return {
    id: row.id,
    name: draft.name,
    headline: draft.headline,
    sample: false,
    status: row.published_revision === null ? "draft" :
      row.published_revision === row.revision ? "published" : "updated",
    updatedAt: row.updated_at,
    draft,
    revision: row.revision,
    published: row.published === null ? null : JSON.parse(row.published),
    publishedRevision: row.published_revision,
  };
}

export function createProfileStore(store: SqliteStore) {
  const { db } = store;
  db.exec(`
    CREATE TABLE IF NOT EXISTS profiles (
      id TEXT PRIMARY KEY,
      creation_key TEXT UNIQUE NOT NULL,
      draft TEXT NOT NULL CHECK(json_valid(draft)),
      revision INTEGER NOT NULL CHECK(revision > 0),
      published TEXT CHECK(published IS NULL OR json_valid(published)),
      published_revision INTEGER,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS profiles_updated ON profiles(updated_at DESC);
  `);

  function row(id: string) {
    return db.prepare("SELECT * FROM profiles WHERE id=?").get(id) as ProfileRow | undefined;
  }

  function get(id: string) {
    if (id === sampleId) return structuredClone(sample);
    const profile = row(id);
    if (!profile) throw new HttpError(404, "展示页不存在");
    return detail(profile);
  }

  return {
    list(): ProfileEntry[] {
      const rows = db.prepare("SELECT * FROM profiles ORDER BY updated_at DESC, rowid DESC").all() as ProfileRow[];
      return [sample, ...rows.map(detail)].map(({ id, name, headline, status, sample, updatedAt }) =>
        ({ id, name, headline, status, sample, updatedAt }));
    },
    get,
    submit(profile: ProfileContent, pageId: string | undefined, creationKey: string, expectedRevision?: number) {
      if (pageId === sampleId) throw new HttpError(409, "固定样板不能修改，请新建自己的展示页");
      if (pageId && expectedRevision === undefined)
        throw new HttpError(400, "更新展示页时须提供当前草稿版本");
      const data = JSON.stringify(profile);
      return store.transaction(() => {
        const current = pageId ? row(pageId) : db.prepare(
          "SELECT * FROM profiles WHERE creation_key=?",
        ).get(creationKey) as ProfileRow | undefined;
        if (pageId && !current) throw new HttpError(404, "展示页不存在");
        if (!current) {
          const id = randomUUID();
          db.prepare("INSERT INTO profiles(id,creation_key,draft,revision,updated_at) VALUES (?,?,?,1,?)")
            .run(id, creationKey, data, new Date().toISOString());
          return get(id);
        }
        if (!pageId || data === current.draft) return detail(current);
        if (expectedRevision !== current.revision)
          throw new HttpError(409, "草稿已有更新，请读取最新版本后修改");
        db.prepare("UPDATE profiles SET draft=?,revision=revision+1,updated_at=? WHERE id=?")
          .run(data, new Date().toISOString(), current.id);
        return get(current.id);
      });
    },
    publish(id: string, revision: number) {
      if (id === sampleId) throw new HttpError(409, "固定样板已经发布");
      return store.transaction(() => {
        const current = row(id);
        if (!current) throw new HttpError(404, "展示页不存在");
        if (current.revision !== revision)
          throw new HttpError(409, "草稿已有更新，请预览并确认最新版本");
        if (current.published_revision === revision) return detail(current);
        db.prepare(`
          UPDATE profiles
          SET published=draft,published_revision=revision,updated_at=?
          WHERE id=?
        `).run(new Date().toISOString(), id);
        return get(id);
      });
    },
  };
}
