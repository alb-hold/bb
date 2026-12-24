import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { createConnection } from "../src/connection.js";
import { migrate } from "../src/migrate.js";
import { createMigratedConnection } from "../src/testing.js";

const liveSchemaPath = fileURLToPath(
  new URL("./fixtures/fork-live-upgrade-schema.sql", import.meta.url),
);
const oursForkMigrationWhens = [
  1792163858066, 1792183118231, 1792193667184, 1792200133276, 1792262861731,
];
const addedMigrations = [
  {
    createdAt: 1792453324528,
    hash: "9fec044e3b7902083cde83067c20b03b3e71076a25bb3e6a0e56090f2a92ac3c",
  },
  {
    createdAt: 1792693676447,
    hash: "a26f91de1b18228b2739eded945ee5c7bf40886efc1a78818dee7f14a351f32d",
  },
  {
    createdAt: 1793141159432,
    hash: "3b73cc223c28a2293fc475d9bd2476673e2b64baae69b9bfe117ef9a6f03878f",
  },
  {
    createdAt: 1793478080130,
    hash: "28b8a2a205bc4a05aee1eba9aced9729930f97cac98b71a4aca279450e861d48",
  },
  {
    createdAt: 1793647846761,
    hash: "a2edda6ce9e694aee066639b02f81d2f57d7e4789c035d75a0be61633e49f214",
  },
  {
    createdAt: 1794030334993,
    hash: "3a4dc9954fe04017318810fb4665bd6ba9dfa4abdc71074ed2e7c5d7bb6fc32e",
  },
  {
    createdAt: 1794762191729,
    hash: "e04a7d094e8c6b541567f80a9ee9cd566ce54d9cace8b65d0b901bcf8389ae63",
  },
  {
    createdAt: 1794850000000,
    hash: "1ce3a6abd66762f4f34121e0135ea50b009d270e0400d2dbc1434bfd36c27f22",
  },
  {
    createdAt: 1794850000001,
    hash: "fe99416903f17d99c87cfb9a0c26861e798cccf6d65be93fada0741bda361963",
  },
  {
    createdAt: 1794850000002,
    hash: "11156322dda88868d864492e85877c973c3edf1404b3bc521d0710989a120436",
  },
  {
    createdAt: 1794850000003,
    hash: "f1329637cde53d7c05fee85a748bc6b1a74c6dd25de5b16af66e6b2bc7eec4d6",
  },
  {
    createdAt: 1794850000004,
    hash: "081722dd0217e0714a1168809f5117405d5585150f6ecaf7770ca4cc2310cd06",
  },
  {
    createdAt: 1794850000005,
    hash: "3988923282f618cff346fcc057b7eb9a5b79f6af8f39332385a898ca46660336",
  },
  {
    createdAt: 1794850000006,
    hash: "56cc25956150a5875f257d690109c2d7a042421efdc0f182df8e1f43bb6ec818",
  },
  {
    createdAt: 1794850000007,
    hash: "1253dfa5ae43984d194d94d4e518c6ca7454c8363074b091e2158067c8ece5e4",
  },
  {
    createdAt: 1794850000008,
    hash: "31f31680cf2f00fe4dbb4d26570882656a366f940a2f70f2bcbbf4c6e2232b3d",
  },
  {
    createdAt: 1794850000009,
    hash: "865ec374e7ac1cc542d6032ef7c01121abcde4580e8ea2e9ea23de04f33c57fb",
  },
  {
    createdAt: 1794850000010,
    hash: "4c8e84e29bc1778b76edc9ff5bcb60938b3e5c8e46bb395ee91a962f8741a70f",
  },
  {
    createdAt: 1795309305528,
    hash: "448e7815c689feec34cf64fcd997078474f8fe64e4186e5f7132695bc6a34d2b",
  },
  {
    createdAt: 1795324860765,
    hash: "86253943b1d151266f09ccf8ee7f478860ad8571f4d638762fdbee734204d8bc",
  },
  {
    createdAt: 1795519008894,
    hash: "38b238d926f629a16ff0c9bd11e4e4f12fde1362bfe79aa814f9d93bffcbf911",
  },
  {
    createdAt: 1795797359673,
    hash: "1348b8193e4fbf67e50b124d556359047d20ff3e565c1c780f9a106c0f18c388",
  },
  {
    createdAt: 1795800861365,
    hash: "6b216e803d2b73c07eb49d380b1e6e80ea73bba633cd7c9d7742abae3a4bd5d7",
  },
  {
    createdAt: 1795800861366,
    hash: "48506d2da246ed0e461d1cfcdf19ab8c501ef48cc411c8a9e7fb26dd69aa8218",
  },
  {
    createdAt: 1795800861367,
    hash: "b81a0a39e71db5349200e8866bd8a30ad9724013eabf2d3859905b46a97e7eab",
  },
  {
    createdAt: 1795800861368,
    hash: "6a79d43db64e0b72d6d164c5480860b45ad45b22401506fa7cce4ce217cbd101",
  },
  {
    createdAt: 1795800861369,
    hash: "5fe73a5228e0897bca89c62349d642c9e6753748d6a558adbef7113963573446",
  },
  {
    createdAt: 1795800861370,
    hash: "152ff6940cecc36a0e98838c353485554730163a8cd685fe9e7d08e8b354cde4",
  },
  {
    createdAt: 1795800861371,
    hash: "9f7dc0d3a24039f06de6d2de45f54a00b01e1a5f6977d28ada08520e8c34f6ff",
  },
  {
    createdAt: 1795800861372,
    hash: "a6d56789a58f3f8a14e4357eddb4a414f12db6c78f05e2f1b27682cfcb2eb49a",
  },
  {
    createdAt: 1795800861373,
    hash: "eee598791d3a8d38ac45b3f60a77a07ca99171a41ae501a66f7cc76da211e957",
  },
  {
    createdAt: 1795800861374,
    hash: "961b1326faeb823f6eca7c614c415c67d0dc95af2e90f9dfaf2374bc9ede10c7",
  },
  {
    createdAt: 1795800861375,
    hash: "70f6e34888d04071f56b1bb3a5ac2a714e4d40bcf9780f999e0bc3ef3cb9ae93",
  },
  {
    createdAt: 1795800861376,
    hash: "fb30ab5d9ec7f226f9fb6de675baaaa7695730f336fb48eca7f08fe13b5e29c6",
  },
  {
    createdAt: 1795800861377,
    hash: "60cbcf6285719c626955db52674812ab9c8d9cb6a0410723b2b70f04d6f9270e",
  },
  {
    createdAt: 1795800861378,
    hash: "3537d59aaeba329304981f601f2d7d53c8e1ae7af1a479576c26adacaca5578d",
  },
  {
    createdAt: 1795800861379,
    hash: "5dbaea4928b558c885f14a52858e6b35b76c21921c0f2b405949106f03b396fb",
  },
  {
    createdAt: 1796163942393,
    hash: "12ed0944825d2bb033efcdcea65ba668eb81542dd89043e23b707854378cf9b6",
  },
  {
    createdAt: 1796418755125,
    hash: "2fca538497036cb3a32429276f36ef29cb4f906f1b3987bc4997fc91e8d88ab0",
  },
  {
    createdAt: 1796430744417,
    hash: "2d0f1f04074b1e938c2a8000f7c52973bcbaa94db4437a7f4dbae7e5ed892c78",
  },
  {
    createdAt: 1796490493748,
    hash: "1305f3b6237114424750fffc88d8994276fe028b8a098be39055c03f9bd5b3f0",
  },
  {
    createdAt: 1796504274670,
    hash: "e379b69d28ebabd4633f6f82eb6f1fadbe4de0dd009ae0e1c74b0e2ec7100c45",
  },
  {
    createdAt: 1796504666894,
    hash: "069a6922d171c26d49fbc07f9b5053fa1887137caf96b45ac0380400726408be",
  },
  {
    createdAt: 1796793724467,
    hash: "19d382d72a043e5464f825b9bb2053ce293fa1aecefb5cd6090f0590c739c7fc",
  },
  {
    createdAt: 1796793725040,
    hash: "64734b969fc6d0d051e6cee50f396e65c3de57149633591709fffb19bc46f208",
  },
];
const ignoredIndexName = "fork_events_item_completion_lookup_idx";

function schema(db: ReturnType<typeof createConnection>): string[] {
  return db.$client
    .prepare(
      "SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' AND name != '__drizzle_migrations' ORDER BY type, name",
    )
    .all()
    .map((row) => {
      const value = row as { type: string; name: string; sql: string };
      return `${value.type} ${value.name} ${value.sql.replace(/\s+/g, " ").trim()}`;
    })
    .filter((entry) => !entry.includes(` ${ignoredIndexName} `));
}

function importLiveSchema(db: ReturnType<typeof createConnection>): void {
  const sql = readFileSync(liveSchemaPath, "utf8").replace(
    /^CREATE TABLE ['"]?thread_search_segments_fts_(?:data|idx|content|docsize|config)['\"]?[^;]*;\s*$/gm,
    "",
  );
  db.$client.exec(sql);
}

describe("upstream database migration reconciliation", () => {
  it("upgrades an ours live schema and matches a fresh migrated database", () => {
    const live = createConnection(":memory:");
    const fresh = createMigratedConnection();
    try {
      importLiveSchema(live);
      const priorForkTables = live.$client
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'fork_%' ORDER BY name",
        )
        .all()
        .map((row) => (row as { name: string }).name);
      const priorMigrationRows = live.$client
        .prepare(
          "SELECT hash, created_at AS createdAt FROM __drizzle_migrations ORDER BY created_at",
        )
        .all() as { hash: string; createdAt: number }[];
      const priorMigrationWhens = new Set(
        priorMigrationRows.map((row) => row.createdAt),
      );

      expect(
        oursForkMigrationWhens.filter((when) => priorMigrationWhens.has(when)),
      ).toEqual(oursForkMigrationWhens);
      expect(() => migrate(live)).not.toThrow();

      const addedMigrationRows = (
        live.$client
          .prepare(
            "SELECT hash, created_at AS createdAt FROM __drizzle_migrations ORDER BY created_at",
          )
          .all() as { hash: string; createdAt: number }[]
      ).filter((row) => !priorMigrationWhens.has(row.createdAt));
      const forkTablesAfter = new Set(
        (
          live.$client
            .prepare(
              "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'fork_%' ORDER BY name",
            )
            .all() as { name: string }[]
        ).map((row) => row.name),
      );

      expect(addedMigrationRows).toEqual(addedMigrations);
      expect(
        live.$client
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'terminal_sessions_status_thread_idx'",
          )
          .get(),
      ).toEqual({ name: "terminal_sessions_status_thread_idx" });
      expect(
        priorForkTables.filter((name) => !forkTablesAfter.has(name)),
      ).toEqual([]);
      expect(schema(live)).toEqual(schema(fresh));
    } finally {
      live.$client.close();
      fresh.$client.close();
    }
  });
});
