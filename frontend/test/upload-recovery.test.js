import assert from 'node:assert/strict';
import test from 'node:test';
import { createUploadCheckpoint, uploadFile } from '../src/lib/upload.js';
import { uploadFileShared } from '../src/lib/uploadShared.js';
import { createUploadQueue } from '../src/lib/uploadPolicy.js';

const chunkSize = 19 * 1024 * 1024;

for (const shared of [false, true]) {
  test(`${shared ? 'shared' : 'private'} upload resumes the interrupted part and retries finalization alone`, async t => {
    const file = new File([new Uint8Array(chunkSize + 1)], 'sample.bin');
    const checkpoint = createUploadCheckpoint(file, 'folder', false);
    const chunks = [];
    const base = shared ? '/api/shares/link' : '/api';
    globalThis.window = globalThis;
    globalThis.XMLHttpRequest = class {
      upload = {};
      open(method, url) {
        assert.equal(url, base + '/upload-chunk');
      }
      send(form) {
        const index = Number(form.get('index'));
        chunks.push(index);
        if (chunks.length === 2) return this.onerror();
        this.status = 200;
        this.responseText = JSON.stringify({ index, size: form.get('blob').size, receipt: 'part-' + index });
        this.onload();
      }
    };
    t.after(() => {
      delete globalThis.XMLHttpRequest;
      delete globalThis.window;
    });
    let saves = 0;
    t.mock.method(globalThis, 'fetch', async (url, init) => {
      assert.equal(url, base + '/upload-finalize');
      const data = JSON.parse(init.body);
      assert.equal(data.folder_id, 'folder');
      assert.deepEqual(data.parts, [{ receipt: 'part-0' }, { receipt: 'part-1' }]);
      if (++saves === 1) throw new Error('Connection lost while saving');
      return Response.json({ file: { id: 'saved' } });
    });
    const progress = [];
    const upload = () => {
      const args = [file, p => progress.push(p), 'folder', new AbortController().signal, checkpoint];
      return shared ? uploadFileShared('link', ...args) : uploadFile(...args);
    };
    await assert.rejects(upload(), /Part 2\/2 failed/);
    progress.length = 0;
    await assert.rejects(upload(), /Connection lost while saving/);
    assert.equal(progress[0].loaded, chunkSize);
    assert.deepEqual(await upload(), { id: 'saved' });
    assert.deepEqual(chunks, [0, 1, 1]);
    assert.deepEqual(checkpoint.parts, [null, null]);
  });
}

test('bulk and individual retries share worker slots and each entry runs once', async () => {
  const queue = createUploadQueue(1);
  const calls = [];
  let release;
  const first = queue.enqueue('first', () => new Promise(resolve => { release = resolve; }));
  const retry = queue.enqueue('failed', () => calls.push('retry'));
  queue.enqueue('first', () => calls.push('duplicate active'));
  queue.enqueue('failed', () => calls.push('duplicate queued'));
  assert.deepEqual(calls, []);
  release();
  await Promise.all([first, retry]);
  assert.deepEqual(calls, ['retry']);
  await assert.rejects(queue.enqueue('failed', async () => { throw Error('offline'); }));
  await queue.enqueue('failed', () => calls.push('manual retry'));
  assert.deepEqual(calls, ['retry', 'manual retry']);
});

test('private checkpoints keep folders separate and resend only receipts rejected by the server', async t => {
  const storage = new Map();
  globalThis.sessionStorage = {
    getItem: key => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, value),
    removeItem: key => storage.delete(key),
  };
  globalThis.window = globalThis;
  t.after(() => {
    delete globalThis.window;
    delete globalThis.sessionStorage;
    delete globalThis.XMLHttpRequest;
  });
  const file = new File([new Uint8Array(chunkSize + 1)], 'sample.bin');
  const checkpoint = createUploadCheckpoint(file, 'first');
  checkpoint.save(0, 'valid');
  checkpoint.save(1, 'expired');
  assert.deepEqual(createUploadCheckpoint(file, 'second').parts, [null, null]);
  const restored = createUploadCheckpoint(file, 'first');
  const sent = [];
  globalThis.XMLHttpRequest = class {
    upload = {};
    open() {}
    send(form) {
      sent.push(Number(form.get('index')));
      this.status = 200;
      this.responseText = JSON.stringify({ index: 1, size: 1, receipt: 'fresh' });
      this.onload();
    }
  };
  t.mock.method(globalThis, 'fetch', async (_, init) => {
    const { parts } = JSON.parse(init.body);
    if (parts[1].receipt === 'expired') {
      return Response.json({ error: 'UPLOAD_RECEIPT_INVALID', invalidParts: [1] }, { status: 400 });
    }
    assert.deepEqual(parts, [{ receipt: 'valid' }, { receipt: 'fresh' }]);
    return Response.json({ file: { id: 'saved' } });
  });
  await uploadFile(file, () => {}, 'first', undefined, restored);
  assert.deepEqual(sent, [1]);
  assert.equal(storage.size, 0);
});
