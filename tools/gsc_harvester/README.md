# GSC MCP Harvester (TypeScript)

Production-grade, strictly typed Google Search Console harvesting pipeline using MCP tools.

## What It Does

- Pulls search analytics for last 30 days (queries and landing pages) for a target site.
- Identifies high-impression, low-click opportunities (default: position 5-15 and CTR < 2%).
- Pulls indexing diagnostics and sitemap status for crawl/indexation checks.
- Stores raw and normalized snapshots under `data/gsc/` with timestamped filenames.

## Architecture

- `src/client.ts`: MCP client layer with retries and rate-limit handling.
- `src/transform.ts`: normalization and opportunity analysis.
- `src/storage.ts`: timestamped JSON persistence.
- `src/pipeline.ts`: orchestration across all layers.
- `src/types.ts`: strict shared contracts.
- `src/discover-tools.ts`: schema discovery helper.

## Setup

1. Install dependencies:

```bash
cd tools/gsc_harvester
npm install
```

When preparing local configuration from `.env.example`, omit the legacy
`GSC_MCP_COMMAND=uvx` assignment. The launcher resolves its trusted default directly.

## Approved MCP Runtime (Operational)

Install the native `uvx` executable in the OS account's `.local/bin` directory
(`uvx.exe` on Windows). Use a direct installation without symlinks or directory junctions.
Leave `GSC_MCP_COMMAND` and `--mcpCommand` unset, or supply that exact canonical absolute path.
Bare names and PATH lookups are disabled.

All launches use the argument array `["--from", "mcp-search-console==0.3.2", "mcp-search-console"]`
with the shell disabled. The diagnostic version check accepts a legacy override, but every launch
still requires this exact package pin and executable.

## Step 1 - Discover Exact MCP Tool Schemas

Run:

```bash
npm run discover
```

This prints matching tool names and input schemas so you can set:

- `GSC_TOOL_SEARCH_ANALYTICS` (default: `get_search_analytics`)
- `GSC_TOOL_INDEXING_STATUS` (default: `inspect_url_enhanced`)
- `GSC_TOOL_SITEMAP_STATUS` (default: `get_sitemaps`)

## Step 2 - Run Harvester Pipeline

```bash
npm run harvest -- --siteUrl=sc-domain:happyfacesla.com
```

Read-only safety note:

```bash
GSC_ALLOW_DESTRUCTIVE=false npm run harvest -- --siteUrl=sc-domain:happyfacesla.com
```

Optional parameters:

- `--days=30`
- `--rowLimit=1000`
- `--topLimit=50`
- `--minPosition=5`
- `--maxPosition=15`
- `--maxCtr=0.02`
- `--minImpressions=100`
- `--outputDir=../../data/gsc`

## Output Files

- `data/gsc/raw/gsc-raw-<timestamp>.json`
- `data/gsc/normalized/gsc-normalized-<timestamp>.json`

The normalized output includes:

- `topQueries`
- `topPages`
- `opportunities`
- `indexingDiagnostics`
- `sitemapStatuses`
- `flags` for sitemap errors, crawl errors, and unindexed page count
