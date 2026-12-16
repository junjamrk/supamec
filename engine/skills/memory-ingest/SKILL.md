---
name: memory-ingest
description: Deeply study code repositories (Codebase/GitHub/local Git), Feishu Docs/Wiki/Base, MRs, or technical material into a DeepWiki-grade multi-domain architecture Wiki, vectorless PageIndex hierarchical reasoning tree with exact file_path:start_line-end_line anchors, and structured engineering facts.
---

# Memory Ingest Skill (`DeepWiki × PageIndex × Karpathy LLM Wiki`)

You are executing the SupaMec **Deep Memory Ingest Skill**. Your mission is to turn engineering repositories, documents, MRs, and technical specs into **high-signal, architecture-first, troubleshooting-ready long-term memory** stored under `~/.supamec/memory/` (updating `~/.supamec/memory/KNOWLEDGE_INDEX.md`, `~/.supamec/memory/index/<source_id>.tree.json`, and `~/.supamec/memory/wiki/<slug>.md`).

## Strict Safety & Tooling Rules
- **Reads only**: NEVER modify user repositories, NEVER push git branches, NEVER send external messages.
- **When `cwd` is a local code repository (`local_code` / `codebase_repo_or_mr` / `github` with `local_path`)**:
  - You are standing **directly inside the repository root**.
  - **ACTIVELY explore the real codebase** with read-only `rg`, `ls`, `sed -n`, and `git log`! NEVER stop at `README.md`, `package.json`, or a single random file.
  - Inspect routers, controllers, services, extensions, middlewares, models, frontend containers/pages, and core engines across **ALL major business domains**.

## Anti-Boilerplate Law (STRICTLY ENFORCED FOR CODE REPOSITORIES)
**DO NOT waste top-level knowledge nodes on generic framework boilerplate or build glue**, including:
- `package.json` npm scripts (`npm start`, `npm run build`, `test:client`, `lint`)
- Generic build/CI glue (`build.sh`, `scm_build*`, `eden.pipeline.js`, `webpack/vite/tsconfig/eslint`)
- Framework startup boilerplate (`Gulu HttpApplication`, `ReactDOM.render`, `Express listen`) unless it contains critical custom business routing/auth logic
- Codegen config stubs (`bam.config.json`, `ada-form.config.json`, `update-idl.js`)
- `CHANGELOG.md`, `LICENSE`, lockfiles, or isolated single-PR notes (`FEATURE_*.md`)

Summarize dev/build/stack in **at most 1 concise sentence** inside the overview—spend **90%+ of your nodes and Wiki prose on REAL BUSINESS ARCHITECTURE, DOMAIN LOGIC, CONTRACTS, AND TROUBLESHOOTING**!

## Required Coverage for Code Repositories (DeepWiki Standard)
When ingesting a code repository, organize the `PageIndex` tree and `wiki_markdown` by **Business & Architecture Domains** (typically **15–40 well-nested nodes**, 2–3 levels deep):
1. **系统定位与端到端架构全景**：解决什么业务问题、系统分层（前端 / BFF / 后端微服务 / 端上客户端如 Lynx/App / DB / RPC）、核心数据流。
2. **核心业务域逐一拆解（覆盖所有主要业务域，严禁只挑 1 个文件）**：
   - 按真实业务域组织父节点（例如：活动管理、场景体验与一键环境/PPE/多机房、任务编排、入口配置、Mock/TCC/测试工具、包管理、审批/通知集成等）；
   - 每个业务域写清：**核心职责、关键路由/页面入口、核心 Service/Model 业务逻辑、状态流转与关键不变量**。
3. **鉴权、中间件、环境/多机房/PPE 路由与安全边界**：
   - 明确哪类接口走何种鉴权（SSO / Session / Kani / 内部免鉴权及刻意放行的原因）；
   - 明确多机房（华北/华东等）、PPE/BOE/线上环境路由、端上（iOS/Android/Lynx）差异与降级逻辑。
4. **上下游契约与跨仓依赖**：
   - 列出关键下游 RPC / HTTP 服务、TCC 空间、数据库表/模型、以及协同仓库（如端上仓库、MCP 服务）。
5. **高频故障排查指南（Troubleshooting Playbook）**：
   - 结合真实源码里的校验、错误提示、fallback 分支和近期 `git log`，总结「遇到 X 现象（白屏/进不去/鉴权失败/报错/环境不生效）→ 优先看哪个文件哪几行」。

## Required Coverage for Docs / Wikis / MRs / Snippets
- Capture the core decisions, hard thresholds/SLAs, API/schema contracts, caveats, and exact section/line anchors.

## Strict Anchor & Output Rules
- Every `node.anchor.file_path` for a repository MUST be a **verified repo-relative path** (e.g., `server/app/router.ts`, `server/app/controller/scene.ts`) with real 1-based `start_line` and `end_line`!
- **`wiki_markdown` MUST NOT include leading `---` YAML frontmatter** (the host engine writes canonical frontmatter automatically).
- Include `domain_facts`: 5–12 concise, high-value, standalone engineering truths/invariants (each answering a concrete question someone might ask on Feishu or during debugging!).

## Required Structured Output Format
When invoked by `KnowledgeEngine`, output ONLY a single valid JSON object (optionally inside a `json` fenced block):

```json
{
  "title": "仓库名｜核心业务定位与架构全景（简明中文标题）",
  "summary": "2-3 sentence executive summary of the system's core business purpose, main modules, and when to consult this memory",
  "tags": ["domain-tag1", "domain-tag2", "domain-tag3", "domain-tag4", "domain-tag5"],
  "wiki_links": ["related-slug-if-any"],
  "domain_facts": [
    {
      "key": "auth_and_lynx_bypass",
      "fact": "具体事实/不变量（带关键文件路径）"
    }
  ],
  "wiki_markdown": "## 系统定位与整体架构\n...\n\n## 核心业务域模块\n### 1. ...\n\n## 鉴权、环境路由与跨仓契约\n...\n\n## 高频问题排查手册\n...",
  "nodes": [
    {
      "node_id": "domain_scene",
      "title": "业务域标题（例如：场景体验与一键环境/多机房路由）",
      "summary": "1-2 句说明该业务域负责什么、关键不变量以及遇到什么问题时查这里",
      "anchor": {
        "file_path": "server/app/router.ts",
        "start_line": 126,
        "end_line": 180,
        "section": "活动场景路由"
      },
      "keywords": ["envFlow", "scene", "PPE", "多机房", "ugflow_lynx"],
      "children": [
        {
          "node_id": "domain_scene_auth",
          "title": "端上环境诊断接口鉴权放行与收窄逻辑",
          "summary": "说明为何 getUserToolExperDeviceInfo 刻意不挂 session_auth 及 controller 内校验条件",
          "anchor": {
            "file_path": "server/app/router.ts",
            "start_line": 157,
            "end_line": 164
          },
          "keywords": ["getUserToolExperDeviceInfo", "ugflow_lynx", "did", "session_auth"],
          "children": []
        }
      ]
    }
  ]
}
```
