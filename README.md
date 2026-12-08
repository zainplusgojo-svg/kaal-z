# Kaal Z — Multi-Agent AI Platform

Kaal Z gives you one simple chatbot backed by 1 CEO, one Manager, and 3 Workers (`Worker 1`, `Worker 2`, `Worker 3`), dedicated role-based API routing (plus Ollama), parallel execution, and automated QA verification.

## Option 1: Open Directly in Browser (Standalone HTML)

After extracting the folder, double-click **`kaal-z.html`** (or **`index.html`**, which opens `kaal-z.html` automatically).
- Works immediately in Chrome, Edge, or Firefox with zero installation or terminal commands.
- Open the **APIs** tab to configure API keys for CEO, Manager, Worker 1, Worker 2, and Worker 3 (or local Ollama endpoints at `http://127.0.0.1:11434`).

## Option 2: Run Full-Stack Server (SQLite + Server-Side Keys)

Requires **Node.js 22+**:
```bash
npm install
npm run dev
```
Then open **http://localhost:3000**.
