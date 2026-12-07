import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createServer } from 'vite';

test('private preview renders the file row returned by the detail endpoint', async () => {
  const vite = await createServer({
    root: fileURLToPath(new URL('..', import.meta.url)),
    server: { middlewareMode: true, hmr: false },
    appType: 'custom',
  });
  const client = new QueryClient();
  try {
    const { FilePreview } = await vite.ssrLoadModule('/src/components/FilePreview.jsx');
    const file = {
      id: 'photo', filename: 'sample.jpg', kind: 'image', mime: 'image/jpeg',
      size_bytes: 256, created_at: '2026-01-01', parts: [], folder_id: null,
    };
    client.setQueryData(['file', file.id], file);
    const html = renderToString(createElement(QueryClientProvider, { client },
      createElement(FilePreview, { fileId: file.id, onClose() {} })));
    assert.match(html, /<img[^>]+src="\/api\/files\/photo\/stream"/);
    assert.match(html, /<h2[^>]*>sample\.jpg<\/h2>/);
  } finally {
    client.clear();
    await vite.close();
  }
});
