# PDF Conversion Tool Manual

This tool uses **Playwright** to convert HTML files into PDF or PNG formats. It supports bulk conversion via directory scanning or CSV lists, and includes support for Thai (Sarabun) and Noto fonts.

## Prerequisites

- **Docker** and **Docker Compose** installed on your system.
- Source HTML files (e.g., in `./statements` or `./pages`).
- Output directory (e.g., `./pdfs`).

## Installation & Setup

The tool is containerized. You can build the image using Docker Compose:

```bash
docker compose build pdf-convert
```

Or manually:

```bash
cd pdfconvert
docker build -t my-playwright-sarabun:latest .
```

## Usage Modes

The tool supports three primary modes of operation:

### 1. Folder Mode (Recursive)

Scans a directory for HTML files and converts them all.

**Command:**

```bash
docker compose run --rm pdf-convert \
  --in /work/pages \
  --out /work/pdfs \
  --recursive \
  --paper=A4 \
  --orientation=portrait \
  --concurrency=4
```

### 2. CSV Mode

Reads a CSV file containing a list of files to convert.

**Command:**

```bash
docker compose run --rm pdf-convert \
  --csv /app/list.csv \
  --out /work/pdfs \
  --single \
  --paper=A4 \
  --orientation=portrait \
  --concurrency=3
```

*Note: Ensure your CSV file is mounted to `/app/list.csv` or the path specified.*

**CSV File Format:**

The CSV file should contain one entry per line. Lines starting with `#` are ignored.

Format: `Input Path, [Optional Output Path]`

- **Input Path**: Can be a local file path (relative to the CSV file's directory) or a URL.
- **Output Path**: (Optional) Specific output filename or path. If omitted, the tool generates a filename based on the input.

**Examples:**

```csv
# Local files
cover.html, cover.pdf
chapter1.html
subfolder/page.html, out/page_v2.pdf

# URLs
https://example.com, example_homepage.pdf
```

### 3. Single File Mode

Convert a specific file quickly by overriding arguments.

**Command:**

```bash
docker compose run --rm pdf-convert \
  /work/pages/myfile.html \
  /work/pdfs/myfile.pdf \
  --paper=A5 \
  --orientation=landscape
```

## Output Formats

### PDF (Default)

By default, the tool generates PDF files. You can explicitly specify this (optional):

```bash
--pdf
```

### PNG Images

To generate PNG images instead of PDFs:

```bash
--png
```

**Example:**

```bash
docker compose run --rm pdf-convert \
  --in /work/pages \
  --out /work/pngs \
  --recursive \
  --png \
  --paper=A4
```

## Command Reference

| Flag | Description | Default |
|------|-------------|---------|
| `--in <path>` | Input directory containing HTML files. | Required for Folder Mode |
| `--out <path>` | Output directory for generated files. | Required |
| `--csv <path>` | Path to CSV file list. | Required for CSV Mode |
| `--recursive` | Recursively scan subdirectories in `--in` (Folder Mode only). | `false` |
| `--single` | Treat input as a single item/list (used with CSV). | `false` |
| `--paper <size>` | Paper size (e.g., `A4`, `A5`, `Letter`). | `A4` |
| `--orientation <type>` | Page orientation: `portrait` or `landscape`. | `portrait` |
| `--scale <number>` | Scale factor for rendering (e.g., `0.8`, `1.0`). | `1` |
| `--concurrency <num>` | Number of parallel browser instances. | `1` |
| `--png` | Output as PNG images. | `false` |
| `--pdf` | Output as PDF files. | `true` |

## Advanced Use Cases

### High-Quality PNGs for Print

Generate high-resolution PNGs (e.g., 300 DPI) for printing or high-quality displays.

```bash
docker compose run --rm pdf-convert \
  --in /work/pages \
  --out /work/pngs \
  --png \
  --dpi 300
```

### Single-Page Receipts

Force long content to fit onto a single page (useful for receipts or invoices).

```bash
docker compose run --rm pdf-convert \
  --csv /app/list.csv \
  --out /work/pdfs \
  --single \
  --paper A4
```

### Custom Layouts

Adjust margins and scaling to fit content perfectly.

```bash
docker compose run --rm pdf-convert \
  --in /work/pages \
  --out /work/pdfs \
  --margin 0mm \
  --scale 0.8
```

### Force Overwrite

Reprocess files even if they already exist in the output directory.

```bash
docker compose run --rm pdf-convert \
  --in /work/pages \
  --out /work/pdfs \
  --overwrite
```

## Docker Compose Configuration

The service is defined as `pdf-convert` in `docker-compose.yml`.

**Default Volumes:**

- `./statements` -> `/work/pages` (Read-only input)
- `./pdfs` -> `/work/pdfs` (Output)
- `./pdfconvert/list.csv` -> `/app/list.csv` (Read-only CSV input)

**Example `docker-compose.yml` snippet:**

```yaml
  pdf-convert:
    image: my-playwright-batch:latest
    build:
      context: ./pdfconvert
      dockerfile: Dockerfile
    shm_size: '1gb'
    volumes:
      - ./statements:/work/pages:ro
      - ./pdfs:/work/pdfs
      - ./pdfconvert/list.csv:/app/list.csv:ro
```

## Troubleshooting

- **Fonts not rendering:** Ensure the container has built correctly. The Dockerfile installs `fonts-noto` and `sarabun`.
- **Permission errors:** The container runs as `www-data`. Ensure your output directory on the host is writable by the user or group `33` (www-data), or use `chmod 777 ./pdfs` for development.
- **Memory issues:** Playwright can be memory intensive. Increase `--shm-size` in Docker or reduce `--concurrency`.
