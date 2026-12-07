# Orvia RAG System Pipeline Architecture (Post-Phase-B Validated)

Updated from [`docs/ragSystemModeling.png`](ragSystemModeling.png), [`docs/decisions/rag-architecture-ragflow-reference.md`](decisions/rag-architecture-ragflow-reference.md), and empirical Phase B spikes [`#208`](decisions/ocr.md)–[`#211`](decisions/thin-slice-e2e.md).

## End-to-End Ingestion & Interactive Q&A Architecture

```mermaid
flowchart LR
    subgraph ClientAndBackend["Backend & Client Boundary (NestJS api/ + MySQL wamdp_db)"]
        Upload["File Upload & Virus Scan (ClamAV)"]
        Outbox["Transactional Outbox (#223/#224)"]
        BackendAPI["NestJS RAG Client + RBAC Filter (#217/#219)"]
        UI["Mobile / Web Client (0..1 Highlight Overlay)"]
    end

    subgraph AsyncIngestion["Async Indexing Pipeline (rag-worker: 1024M RAM, #225-#238)"]
        IngestAPI["POST /internal/v1/ingest (#225)"]
        RedisQ["Redis Queue + Retry ZSET + DLQ (#226)"]
        Loader["Streaming Loader + SHA-256 Check (#227)"]
        NativePDF["Native PDF: pdfplumber (0.046 s/p, 73 MiB) (#228)"]
        VisualOCR["Scans/Photos: RapidOCR PP-OCRv6_tiny 200 DPI (4.94 s/p) (#229)"]
        Chunker["Structure-Aware + Heading + 0..1 Zone Chunking (#231)"]
        StatusCB["FIFO Status Callback -> Backend (#234)"]
    end

    subgraph SharedModelsAndStores["Shared Model Sidecars & Stores"]
        Embedder["Persistent BGE-M3 INT8 Sidecar (:8081, 1.38 GiB -> 1024-d Dense + Sparse) (#209)"]
        RedisCache["Redis Cache emb:v1 (< 2 ms hit) (#261/#262)"]
        Qdrant["Qdrant v1.13.6 INT8 (Pre-Search ACL Filters, 22-32 ms p95, 286 MiB) (#210)"]
        MySQLRag["mysql-rag Derived Job & Index Registry (#214)"]
        Reranker["Cross-Encoder Reranker bge-reranker-v2-m3 (:8082) (#247)"]
        DeepSeek["DeepSeek V4 Flash (deepseek-chat, thinking: disabled, 8s SLA) (#222)"]
    end

    subgraph QueryPath["Online Interactive Query Pipeline (rag: 512M RAM, < 8s SLA)"]
        ReqRecv["POST /internal/v1/query (#215/#216)"]
        QEmbed["Query Embed + L2 Cache Lookup (#243)"]
        HybridSearch["Dense-Weighted Hybrid + Pre-Search ACL (#246)"]
        EvidenceGate["Rerank + Refusal Floor Check (#247/#248)"]
        Prompt["Fenced Passage Prompt + Injection Guard (#253/#254)"]
        CitationPost["Verify [k] Markers & 0..1 CitationZone (#256/#260)"]
    end

    Upload --> Outbox --> IngestAPI
    IngestAPI --> MySQLRag
    IngestAPI --> RedisQ --> Loader
    Loader -->|"has_text_layer=True"| NativePDF
    Loader -->|"scan / JPEG / PNG / HEIC"| VisualOCR
    NativePDF --> Chunker
    VisualOCR --> Chunker
    Chunker -->|"dense + native sparse"| Embedder
    Embedder --> Qdrant
    Qdrant --> StatusCB --> BackendAPI

    UI --> BackendAPI -->|"X-Request-Id + AccessFilter"| ReqRecv
    ReqRecv --> QEmbed
    QEmbed --> RedisCache
    QEmbed --> Embedder
    QEmbed --> HybridSearch --> Qdrant
    Qdrant -->|"ACL-filtered candidates (0 leaks)"| EvidenceGate
    EvidenceGate --> Reranker
    EvidenceGate -->|"score < threshold"| UI
    Reranker --> Prompt --> DeepSeek --> CitationPost --> BackendAPI --> UI
```

## Key Phase B Validated Constraints

| Component | Locked Choice | Measured Resource / Timing (`2` vCPU Linux) | Next Phase Target |
| :--- | :--- | :--- | :--- |
| **Native PDF Extraction** | `pdfplumber` (`MIT`, `pypdf` fallback) | `0.046 s/page`, `72.85 MiB` RSS, `99.86%` recall | `#228` |
| **Visual OCR & Photos** | `RapidOCR PP-OCRv6_tiny` `200 DPI` + `pillow-heif` (`Tesseract 5` fallback) | `4.94 s/page` (`98.80 s` / 20p scan), `472 MiB` batch RSS | `#229` *(bump worker to `1024M` + `8s/page` timeout)* |
| **Multilingual Embeddings** | `BAAI/bge-m3` INT8 (`1024`-d + native `sparse_linear`) | `24.93 s / 100 chunks`, `79.7 ms / query`, `1,383.9 MiB` RSS, `20.04 s` cold load | `#232`, `#243` *(persistent sidecar `>= 2 GiB`)* |
| **Vector + Hybrid Store** | `Qdrant v1.13.6` (`dense` INT8 + `sparse`) | `286 MiB` RAM @ `100k`, `p50=22.36 ms / p95=32.14 ms` narrow ACL, `0` leaks | `#233`–`#238`, `#244`–`#246` *(pin `qdrant-client>=1.13.0,<1.14.0`)* |
| **Interactive Q&A Path** | `RedisCache` -> `Qdrant` -> `bge-reranker-v2-m3` -> `DeepSeek Flash` | `449.38 ms` local cold (`~103 ms` warm / `~25 ms` cached), `$0.00010`–`$0.00025`/q | `#247`–`#262` |
