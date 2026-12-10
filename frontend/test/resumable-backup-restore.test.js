import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import { Sha256, hashFileSha256 } from '../src/lib/sha256.js';
import { CHUNK_SIZE, createUploadCheckpoint, uploadFile, UploadHttpError } from '../src/lib/upload.js';
import { getRetryableUploads, isPermanentUploadFailure } from '../src/lib/uploadPolicy.js';
import { evaluateBlocked, evaluateExclusion, scanFolderForBackupPreview } from '../src/lib/backupPreview.js';
import { buildRestoreCsv } from '../src/lib/restoreCsv.js';

test('incremental Sha256 and hashFileSha256 match Node crypto across multi-MB slices', async () => {
  const emptyHex = new Sha256().digestHex();
  assert.equal(emptyHex, crypto.createHash('sha256').update(Buffer.alloc(0)).digest('hex'));

  // 5.5 MB payload spans multiple 4 MB streaming slices
  const data = crypto.randomBytes(5 * 1024 * 1024 + 512 * 1024 + 13);
  const expected = crypto.createHash('sha256').update(data).digest('hex');
  const file = new File([data], 'large-clip.mp4', { type: 'video/mp4' });
  const actual = await hashFileSha256(file);
  assert.equal(actual, expected);
});

test('upload pauses on 401 vault lock, resumes from server-confirmed part without re-uploading, and verifies folder', async t => {
  const fileBytes = new Uint8Array(CHUNK_SIZE + 1024);
  fileBytes[0] = 7;
  fileBytes[CHUNK_SIZE] = 9;
  const file = new File([fileBytes], '1gb-sim.mp4', { type: 'video/mp4' });
  const expectedSha = await hashFileSha256(file);
  const checkpoint = createUploadCheckpoint(file, 'target-folder', false);

  const uploadedIndices = [];
  let locked = false;

  globalThis.window = globalThis;
  globalThis.XMLHttpRequest = class {
    upload = {};
    open() {}
    getResponseHeader() { return null; }
    send(form) {
      const idx = Number(form.get('index'));
      if (idx === 1 && !locked) {
        locked = true;
        this.status = 401;
        this.statusText = 'Unauthorized';
        this.responseText = JSON.stringify({ error: 'locked' });
        this.onload();
        return;
      }
      uploadedIndices.push(idx);
      this.status = 200;
      this.responseText = JSON.stringify({
        index: idx,
        size: form.get('blob').size,
        receipt: `receipt-part-${idx}`,
      });
      this.onload();
    }
  };
  t.after(() => {
    delete globalThis.XMLHttpRequest;
    delete globalThis.window;
  });

  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url === '/api/uploads/session') {
      const body = JSON.parse(init.body);
      assert.equal(body.folder_id, 'target-folder');
      assert.equal(body.original_path, 'Vacation/1gb-sim.mp4');
      assert.equal(body.sha256, expectedSha);
      return Response.json({
        uploadId: 'srv-upload-1',
        status: 'uploading',
        confirmedParts: locked
          ? [{ index: 0, size: CHUNK_SIZE, receipt: 'receipt-part-0' }]
          : [],
        confirmedBytes: locked ? CHUNK_SIZE : 0,
      });
    }
    if (url === '/api/upload-finalize') {
      const body = JSON.parse(init.body);
      assert.equal(body.uploadId, 'srv-upload-1');
      assert.equal(body.folder_id, 'target-folder');
      assert.equal(body.sha256, expectedSha);
      assert.equal(body.original_path, 'Vacation/1gb-sim.mp4');
      assert.deepEqual(body.parts, [{ receipt: 'receipt-part-0' }, { receipt: 'receipt-part-1' }]);
      return Response.json({
        file: {
          id: 'file-99',
          filename: '1gb-sim.mp4',
          folder_id: 'target-folder',
          size_bytes: file.size,
          sha256: expectedSha,
          original_path: 'Vacation/1gb-sim.mp4',
        },
      });
    }
    if (url === '/api/files/file-99') {
      return Response.json({
        id: 'file-99',
        filename: '1gb-sim.mp4',
        folder_id: 'target-folder',
        size_bytes: file.size,
        sha256: expectedSha,
      });
    }
    throw new Error(`Unexpected URL: ${url}`);
  });

  const opts = {
    useServerSession: true,
    verifyFolder: true,
    confirmSavedFromServer: true,
    sha256: expectedSha,
    originalPath: 'Vacation/1gb-sim.mp4',
  };

  // First run: part 0 succeeds, part 1 hits 401 VAULT_LOCKED
  await assert.rejects(
    uploadFile(file, () => {}, 'target-folder', undefined, checkpoint, '/api', opts),
    (err) => err instanceof UploadHttpError && err.code === 'VAULT_LOCKED',
  );
  assert.equal(checkpoint.parts[0], 'receipt-part-0');
  assert.equal(checkpoint.parts[1], null);

  // Unlock and resume with a fresh checkpoint (even if browser storage was cleared, server session returns part 0!)
  const freshAfterReopen = createUploadCheckpoint(file, 'target-folder', false);
  const phases = [];
  const saved = await uploadFile(
    file,
    (p) => phases.push(p.phase),
    'target-folder',
    undefined,
    freshAfterReopen,
    '/api',
    opts,
  );
  assert.equal(saved.id, 'file-99');
  assert.deepEqual(uploadedIndices, [0, 1]); // Part 0 was NEVER re-uploaded!
  assert.ok(phases.includes('verifying'));
});

test('error separation handles rate limit Retry-After and excludes permanent failures from Retry All', async t => {
  const file = new File([new Uint8Array(100)], 'clip.mp4', { type: 'video/mp4' });
  const cp = createUploadCheckpoint(file, null, false);

  globalThis.window = globalThis;
  globalThis.XMLHttpRequest = class {
    upload = {};
    open() {}
    getResponseHeader(name) {
      return name === 'Retry-After' ? '12' : null;
    }
    send() {
      this.status = 429;
      this.responseText = JSON.stringify({ error: 'RATE_LIMITED', retryAfterSeconds: 12, message: 'Slow down' });
      this.onload();
    }
  };
  t.after(() => {
    delete globalThis.XMLHttpRequest;
    delete globalThis.window;
  });

  await assert.rejects(
    uploadFile(file, () => {}, null, undefined, cp, '/api'),
    (err) => err instanceof UploadHttpError && err.code === 'RATE_LIMITED' && err.retryAfterSeconds === 12,
  );

  const items = [
    { id: '1', status: 'failed', permanent: false },
    { id: '2', status: 'rate_limited', permanent: false },
    { id: '3', status: 'file_rejected', permanent: true, errorCategory: 'file_rejected' },
    { id: '4', status: 'vault_locked', permanent: false },
  ];
  assert.equal(isPermanentUploadFailure(items[2]), true);
  assert.deepEqual(
    getRetryableUploads(items).map((i) => i.id),
    ['1', '2'],
  );
});

test('backup preview detects excluded, blocked, and SHA-256 duplicates', async t => {
  assert.equal(evaluateExclusion('Folder/.DS_Store', '.DS_Store').excluded, true);
  assert.equal(evaluateExclusion('Folder/.git/config', 'config').excluded, true);
  assert.equal(evaluateExclusion('Folder/video.mp4', 'video.mp4').excluded, false);
  assert.equal(evaluateBlocked(new File([], 'empty.txt')).blocked, true);

  const rawItems = [
    { file: new File(['hello'], 'new.txt'), relativePath: 'Backup/new.txt' },
    { file: new File(['junk'], '.DS_Store'), relativePath: 'Backup/.DS_Store' },
    { file: new File([], 'zero.mp4'), relativePath: 'Backup/zero.mp4' },
  ];

  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url, '/api/backup/preview');
    const body = JSON.parse(init.body);
    assert.equal(body.files.length, 3);
    assert.equal(body.files[0].excluded, false);
    assert.ok(body.files[0].sha256);
    assert.equal(body.files[1].excluded, true);
    assert.equal(body.files[2].blocked, true);
    return Response.json({
      targetFolderPath: '/Archives',
      summary: {
        new: { count: 1, bytes: 5 },
        already_backed_up: { count: 0, bytes: 0 },
        excluded: { count: 1, bytes: 4 },
        blocked: { count: 1, bytes: 0 },
        total: { count: 3, bytes: 9 },
      },
      items: body.files.map((f, i) => ({
        ...f,
        status: i === 0 ? 'new' : i === 1 ? 'excluded' : 'blocked',
      })),
    });
  });

  const preview = await scanFolderForBackupPreview(rawItems, 'arch-1');
  assert.equal(preview.summary.new.count, 1);
  assert.equal(preview.items[0].file.name, 'new.txt');
});

test('buildRestoreCsv outputs path, size, hash, and restore status with proper quoting', () => {
  const csv = buildRestoreCsv([
    {
      filename: 'clip, "raw".mp4',
      full_path: '/Trips/2026/clip, "raw".mp4',
      original_path: 'Camera/clip, "raw".mp4',
      size_bytes: 1073741824,
      sha256: 'deadbeef',
      restore_status: 'Verified',
    },
  ]);
  const lines = csv.trim().split('\r\n');
  assert.equal(lines[0], 'path,original_path,size_bytes,size,hash,restore_status');
  assert.equal(
    lines[1],
    '"/Trips/2026/clip, ""raw"".mp4","Camera/clip, ""raw"".mp4",1073741824,1.0 GB,deadbeef,Verified',
  );
});
