# database-columnar-encoding-version-validator

列式表 chunk 编码版本迁移校验器：消费 column metadata、encoding version、dictionary、NULL bitmap、压缩块与查询事件，判断每个 chunk 的**可解码范围**与**可见值**，并提供按列版本原子切换的迁移/回滚能力。

运行环境：Node.js `24.16.0`（ESM，零第三方依赖；测试只用 `node:test`，压缩只用内置 `node:zlib`）。

## 它解决什么问题

线上列式表的部分 chunk 仍是旧版 dictionary/RLE 编码（layout v1），而新查询层读取列元数据 `encodingVersion` 后按新版编码（layout v2）解释这些字节。一次非原子的“先翻元数据、后转 chunk”造成两类典型故障，本仓库的 `catalog` 夹具完整复现：

- **值被当成 dictionary ID**：`status-a` 是 v1 dictionary chunk（200 条字典、ID 用固定 u8）。旧 ID `199` 的字节是 `0xC7`，v2 把它当作 LEB128 续字节并吞掉下一个 ID 字节，解析出 ID `327`，越出字典大小 200。失败精确定位到 `column=status chunk=status-a field=dictionary.ids[2]`，并给出前 2 行的可解码前缀。
- **NULL 位图错位读取**：`status-b` 的 v1 位图是 MSB-first（NULL 在本地行 1，字节 `0x40`），v2 按 LSB-first 解读后 NULL 被移到本地行 6，紧凑非空符号流随之重新交错，产生“查询成功但值错误”的静默故障。校验器通过物理 v1 解码与查询层 v2 解码对比，定位 `field=nullBitmap` 并报告两侧 NULL 行集合与首个分歧行。

`region`（元数据 v1 / 物理 v1）与 `tier`（元数据 v2 / 物理 v2）是状态一致的健康列；`status`（元数据 v2 / 物理 v1）是待修复的事故列。

## 不连接真实数据库

本项目**不连接任何真实数据库**，也没有数据库驱动或网络请求：

- 演示表由 `src/fixture.js` 用仓库内的二进制编码器在内存中生成；
- `fixtures/catalog.snapshot.json` 是同一表的 JSON 快照，压缩块字节以 base64 保存，可用 `node scripts/build-fixture.mjs` 重新生成；
- `fixtures/query-events.sample.json` 是一份合成的新查询层事件日志；
- 块压缩仅使用 Node 内置 `zlib`（`deflate`/`raw`）。

## 运行测试

在仓库根目录执行：

```bash
node --test
```

或使用 npm 脚本：

```bash
npm test
```

当前共 46 个 `node:test` 用例，覆盖：

| 测试文件 | 覆盖点 |
| --- | --- |
| `test/bitmap.test.js` | MSB/LSB 位图打包解包、跨字节边界、尾部位忽略、截断与越界 |
| `test/dictionary-reorder.test.js` | 字典排序/去重、重排后 ID 重映射、可见值不变、按列隔离 |
| `test/rle-boundaries.test.js` | varint 长度边界 `127/128/16383/16384`、u16 边界 `255/256`、u16 字典 ID、run 越界/零长/坏 ID、跨压缩块切分 |
| `test/null-bitmap.test.js` | 旧位图被新规则误读、`NULL_BITMAP_MISINTERPRETED` 定位、迁移后 NULL 位置保持、截断位图 |
| `test/rollback.test.js` | 坏块导致迁移失败时整列原子回滚（chunk+field）、成功迁移后精确字节回滚、未知列/版本 |
| `test/query-events.test.js` | 校验报告、查询事件消费/reducer、strict 查询错误定位、where/对齐、外部事件日志关联、迁移修复端到端 |
| `test/snapshot.test.js` | JSON 快照/base64 块消费、序列化往返、非法文档 |
| `test/cli.test.js` | `validate` / `query` / `events` / `migrate` 子进程行为与退出码 |
| `test/online-migration.test.js` | 迁移中断不留半提交、迁移期间并发读值一致、回滚逐字节恢复、deflate 压缩预算、有界保留内存、canonical 重排不发生值别名 |

## 在线迁移验收口径

迁移期间不暂停读流量，验收关注的四项指标与实现/测试的对应关系：

| 验收要求 | 实现保证 | 验证方式 |
| --- | --- | --- |
| 跨快照读取零误解码 | 每个 chunk 始终带自身 header marker；查询层按元数据版本解释，物理路径按 marker 解释，二者分歧即 `ENCODING_VERSION_MISMATCH` / `NULL_BITMAP_MISINTERPRETED`；迁移在单个同步提交点同时切换 chunk 与 `encodingVersion` | `test/null-bitmap.test.js`、`test/query-events.test.js`、`test/online-migration.test.js` |
| 查询成功率 / P99 退化可控 | 转换在旁路进行，提交前线上列始终是旧字节；读路径不依赖迁移状态，单 chunk 失败只降级该 chunk 并保留可解码前缀 | `npm run bench`（迁移前后与迁移中并发查询，成功率与 P99） |
| 压缩后台吞吐 ≥ 基线 85% | 迁移复用同一 zlib deflate 路径与相同块数，v2 varint 不增加压缩工作量 | `npm run bench` 输出 `compactionThroughputRatio` |
| 内存峰值 ≤ 基线 1.2 倍 | 迁移只保留一份安全快照 + 一份逐 chunk 累积的替换集，不保留每 chunk 历史；提交后旧集即可回收 | `test/online-migration.test.js` 的有界保留断言与 `npm run bench` 的 `retainedStateVsLiveBytes` |

基准脚本（只读，不写仓库）：

```bash
npm run bench
```

## 命令行用法

```bash
# 校验内置 catalog（事故状态下退出码为 1，输出每个 chunk 的 declared/physical 版本、范围与 findings）
node src/cli.js validate
node src/cli.js validate --snapshot fixtures/catalog.snapshot.json --json

# 以新查询层语义（按列元数据版本）查询；status 失败时在 stderr 指出 chunk 与字段
node src/cli.js query --column status
node src/cli.js query --column region   # 健康列，含 NULL 与 where 过滤示例

# 消费一份查询事件日志并与表元数据/物理字节关联
node src/cli.js events fixtures/query-events.sample.json

# 原子迁移某一列到目标版本（全部 chunk 转换+往返校验成功后才提交版本切换）
node src/cli.js migrate status --to 2
node src/cli.js migrate region --to 2 --out /tmp/region-v2.json
# 注意：migrate 后 CLI 会校验整表；若其它列仍有事故（如未修复的 status），退出码仍为 1

# 重新生成 JSON 快照
node scripts/build-fixture.mjs
```

## 二进制 chunk 格式（摘要）

每个 chunk 由若干**压缩块**组成；解码时先逐块 inflate（或原样读取），再按顺序拼接成完整字节流：

```
Header (11 bytes, little-endian)
  magic            4 bytes  "CCFV" = 43 43 46 56
  layoutVersion    u8        1 = legacy dictionary/RLE ; 2 = new encoding
  encodingTag      u8        1 = dictionary ; 2 = rle
  flags            u8        bit0 = has NULL bitmap
  rowCount         u32 LE
Body
  dictionary       u16 count; 每项 = u16 UTF-8 字节长度 + bytes
  nullBitmap       ceil(rowCount/8) bytes
  symbols / runs
```

| 维度 | v1（旧） | v2（新） |
| --- | --- | --- |
| 字典顺序 | 写入顺序，允许任意排列 | 去重并按 UTF-8 字节序排序（canonical） |
| NULL 位图位序 | MSB-first（行 0 在 `0x80` 位） | LSB-first（行 0 在 `0x01` 位） |
| dictionary ID | 固定宽度：字典 ≤256 用 u8，否则 u16 LE | 0-based unsigned LEB128 varint |
| dictionary 符号 | 每个非 NULL 行一个固定宽 ID（紧凑流，不含 NULL 占位） | 每个非 NULL 行一个 varint ID |
| RLE | `u16 runCount`；每 run = `u16 length` + 固定宽 ID | `varint runCount`；每 run = `varint length` + `varint id` |
| 压缩块 | 每块 `none` 或 `deflate`（zlib），符号可跨块边界 | 同左 |

位图与符号流都只覆盖**非 NULL 行**，解码器按行交错重建完整行向量；因此位图解读错误会同时造成 NULL 错位与值移位。

## 核心模块

- `src/binary.js`：`ByteWriter`/`ByteReader`（u8/u16/u32、LEB128 varint、截断错误）。
- `src/bitmap.js`：MSB/LSB 位图打包解包与 NULL 行集合比较。
- `src/blocks.js`：压缩块切分/合并、zlib deflate 编解码、跨块流拼接。
- `src/codec-v1.js` / `src/codec-v2.js`：两个版本的 body 编码与解码，错误带 `field`（如 `dictionary.ids[2]`、`rle.runs[1].length`、`nullBitmap`、`blocks[0].data`）与失败前缀 `partial`。
- `src/chunk-format.js`：plan→流→块、块→流→版本化解码、`createChunk` 工厂。
- `src/decoder.js`：`decodeForQueryLayer`（按元数据版本，复现新查询层）与 `decodePhysical`（读 header marker，取物理真相）；`inspectChunk` 产出每个 chunk 的 `queryView`/`physicalView`（含 `decodableRange`、`visibleValues`、findings）。
- `src/validator.js`：`validateTable` 聚合列/chunk 报告与 `formatReport`。
- `src/migration.js`：`migrateColumn` 按列原子迁移（快照、逐 chunk 物理解码→目标重编码→往返校验→单点提交）与 `rollbackMigration` 日志回滚；失败抛 `MigrationError` 并携带 `failures[{chunkId,field,code,message}]`，同时发出 `migration:rollback` 事件。
- `src/query.js`：`runQuery`（发 `query:start`/`column:begin`/`chunk:scan`/`chunk:decoded`/`chunk:error`/`query:complete` 事件，支持 where/limit 与 strict 模式）、`consumeQueryEvents` 纯 reducer、`analyzeEventLog` 把外部事件日志关联回元数据与物理字节。
- `src/snapshot.js`：JSON 快照序列化/加载（块字节 base64）。
- `src/fixture.js`：`buildCatalogTable()` 事故夹具与预期值常量。
- `src/cli.js`：上述命令行入口。

## 迁移与回滚语义

1. 迁移以**列**为单位：先深拷贝列元数据与全部 chunk 块字节作为快照；
2. 每个 chunk 用自身 header marker 的物理版本解码出逻辑行（NULL + 可见值）；
3. 按目标版本重建字典（v2 canonical 排序去重）、重排位图位序、用 varint/RLE 边界重编码并压缩分块；
4. 每个新 chunk 立即用目标版本往返解码，逐值比对；
5. 全部成功后在同一同步提交点替换 `column.chunks` 并切换 `column.encodingVersion`；
6. 任一 chunk 失败（坏块、越界、往返不一致）立即恢复快照、发出 `migration:rollback` 并抛出指明 `chunkId` 与 `field` 的 `MigrationError`，列不会停留在“新元数据 + 旧字节”的中间态；
7. 已提交的迁移保留 journal 快照，`rollbackMigration(table, columnId)` 可恢复到迁移前的版本与逐字节块内容。

## 目录结构

```
src/
  binary.js errors.js bitmap.js blocks.js
  codec-shared.js codec-v1.js codec-v2.js chunk-format.js
  decoder.js validator.js migration.js query.js snapshot.js fixture.js cli.js
scripts/build-fixture.mjs
fixtures/catalog.snapshot.json  query-events.sample.json
test/*.test.js
```

## 说明

- 本仓库是校验/迁移参考实现与可执行规格，不依赖、也不连接任何真实数据库；接入真实表时只需把存储层适配为 `{ columns: [{ id, encodingVersion, chunks: [{ id, range, blocks }] }] }` 模型。
- 测试与 CLI 的退出码约定：`validate`/`query`/`events` 在发现 error 级 findings 或 chunk 解码失败时退出码为 `1`，用法错误为 `2`。
