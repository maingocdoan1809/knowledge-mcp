# Kết quả benchmark baseline và kế hoạch cải tiến

Ngày đo: 2026-12-08. Commit đo: `84e3406`. Môi trường: WSL2, Node v24.18.0, SQLite qua `node:sqlite`.
Dữ liệu thô: [`docs/bench/baseline-before.json`](bench/baseline-before.json). Script: [`scripts/bench.mjs`](../scripts/bench.mjs).

## Cách đo

- Seed 1.000, 5.000 và 20.000 node, vector 768 chiều, 100 query mỗi mốc.
- Query dùng từ đồng nghĩa của từ có trong node đích, nên tìm theo từ khóa gặp khó.
- Embedder là bản giả chạy ở loopback, giả lập endpoint Ollama (`/api/embeddings`), có nhiễu `noise=0.6`.
- Cột thời gian phản ánh đúng chi phí của code. Cột recall chỉ kiểm tra logic xếp hạng và việc ghép FTS với vector. Cột recall không nói gì về chất lượng của một model embedding thật.

## Kết quả

| Số node | Chế độ | recall@5 | MRR | p50 (ms) | p95 (ms) |
|---|---|---|---|---|---|
| 1.000 | FTS | 0.18 | 0.072 | 104.5 | 124.6 |
| 1.000 | hybrid | 1.00 | 0.921 | 182.3 | 197.7 |
| 5.000 | FTS | 0.02 | 0.012 | 602.8 | 744.6 |
| 5.000 | hybrid | 0.98 | 0.802 | 1059.9 | 1211.9 |
| 20.000 | FTS | 0.01 | 0.010 | 2376.1 | 2833.7 |
| 20.000 | hybrid | 0.85 | 0.686 | 4328.3 | 4633.0 |

Thời gian nạp dữ liệu bằng `importSnapshot`: 10 s (1.000 node), 58 s (5.000), 470 s (20.000).

## Phát hiện

1. **Độ trễ tăng gần tuyến tính theo số node.** Ở 20.000 node, một lần search mất 4.3 s ở chế độ hybrid và 2.4 s ở chế độ FTS.
2. **Nguyên nhân của độ trễ (đã đọc code, chưa profile).** `searchKnowledge` chạy `SELECT k.* FROM knowledge` rồi `rowToKnowledge` gọi `JSON.parse` cho cột `embedding` của mọi node (`src/db/store.ts`, khoảng dòng 713-720). Việc này xảy ra cả khi embedding đã tắt, vì vậy FTS cũng chậm.
3. **Vector search quét toàn bộ.** `listAllWithEmbeddings()` đọc hết embedding rồi tính cosine bằng JS (`store.ts`, khoảng dòng 701).
4. **Tìm theo từ khóa gần như không ra khi query dùng từ đồng nghĩa.** recall@5 của FTS giảm từ 0.18 xuống 0.01. Đây là hệ quả có chủ đích của bộ eval. Embedding mặc định đang tắt (`embeddingEnabled: false`), nên người dùng mới sẽ gặp đúng tình huống này.
5. **Chất lượng hybrid giảm khi dữ liệu lớn:** recall@5 từ 1.00 xuống 0.85. Nguyên nhân chưa xác định. Giả thuyết cần thử: ngưỡng cứng `sim > 0.25` và công thức trộn điểm cố định `max(fts, substring) * 0.6 + vector * 0.8` (`store.ts`, khoảng dòng 732).
6. **`importSnapshot` của SQLite chậm và mất dữ liệu.**
   - Mỗi `INSERT` chạy riêng, không có transaction, nên nạp 20.000 node mất 470 s.
   - Câu `INSERT` không có cột `project` (`store.ts`, khoảng dòng 881-901). Chuyển DB qua đường này làm mọi node rơi về `project = 'general'`.
7. **`sqlite-vec` dùng được với `node:sqlite`** trên máy đo. Đã thử: bảng `vec0` với `distance_metric=cosine`, truy vấn `MATCH ... AND k=2` trả đúng thứ tự. Phiên bản `v0.1.9`. Cần mở DB với `allowExtension: true`.
8. **Qdrant mới dùng để đồng bộ.** `syncToQdrant` chỉ có `upsert`, `delete`, `test`. Chưa có hàm search qua Qdrant trong `src/db/vector.ts`.

## Kế hoạch

Mỗi bước chạy lại `node scripts/bench.mjs` và so với `docs/bench/baseline-before.json`.

### Giai đoạn 1: sửa điểm yếu

1. **Bỏ parse embedding ở mọi query.** Tách cột `embedding` khỏi `SELECT k.*`. Chuyển vector sang `sqlite-vec` (SQLite) và `pgvector` (Postgres, test bằng container riêng). Mục tiêu đặt ra: FTS ở 20.000 node dưới 100 ms. Đây là mục tiêu, chưa phải kết quả đo.
2. **Sửa `importSnapshot`:** gói trong transaction, ghi cột `project`. Thêm test cho đường chuyển DB.
3. **Điều tra hybrid giảm chất lượng.** Thử reciprocal rank fusion và bỏ ngưỡng cứng. Nếu recall không đổi thì ghi nhận là chưa rõ nguyên nhân.
4. **Embedding mặc định:** tự phát hiện Ollama và bật `nomic-embed-text`. Thêm lệnh `reindex` để embed lại node cũ.
5. **Vòng đời node:** thêm `last_accessed_at`, `access_count`, `status` (`active`, `superseded`, `archived`). Xếp hạng có giảm trọng số theo tuổi, riêng node `importance` cao thì không giảm. Node bị `supersedes` ẩn khỏi search mặc định.
6. **Gộp trùng khi lưu:** nếu cosine vượt ngưỡng (khởi điểm 0.9, chỉnh theo số đo) thì đề xuất gộp hoặc `supersedes`, không tự xóa.
7. **MCP tự bật dashboard:** kiểm tra port 3777, nếu trống thì chạy `dist/web/server.js` ở chế độ detached. Biến `KNOWLEDGE_MCP_NO_WEB=1` để tắt. Log ra file, không in ra stdout vì stdout là kênh giao thức của MCP.
8. README và test cho search, lifecycle, migration.

### Giai đoạn 2: tính năng mới

- Tự trích fact ở cuối phiên qua Stop hook. Agent đề xuất, người dùng duyệt trên UI rồi mới lưu.
- Rerank hai bước: hybrid lấy top 30, rerank xuống 5.
- Scope theo project và user rõ ràng.
- Tool `forget` và `correct`, kèm lịch sử thay đổi để rollback.

### Không làm

Graph traversal phức tạp kiểu Graphiti. Quan hệ hiện có đủ dùng ở quy mô này.

## Giới hạn của benchmark

- Embedder giả, không đại diện cho model thật. Cần chạy lại với Ollama `nomic-embed-text` để biết recall thực tế.
- Một cấu hình phần cứng, một lần chạy mỗi mốc. Chưa đo độ dao động giữa các lần chạy.
- Mốc 20.000 node tốn khoảng 20 phút với code hiện tại. Dùng `--sizes` và `--queries` để chạy nhanh hơn khi phát triển.
