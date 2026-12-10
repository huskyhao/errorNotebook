import type { BatchImportResult, BatchProgress, JobItem, QuestionItem } from '../../types';
import { requestJson } from '../../utils';

type AcceptedQuestion = { questionId: number; jobId: string; status: string };

export async function uploadImages(files: File[], signal: AbortSignal): Promise<AcceptedQuestion | BatchImportResult> {
  const form = new FormData();
  form.append('sourceType', 'image');
  const single = files.length === 1;
  files.forEach(file => form.append(single ? 'file' : 'files', file));
  return requestJson(single ? '/questions/import' : '/questions/batch-import', { method: 'POST', body: form, signal });
}

export function queuedQuestion(id: number): QuestionItem {
  return { id, stem: '', questionType: 'subjective', ocrStatus: 'queued', analysisStatus: 'queued',
    sourceType: 'image', isFavorited: false, options: [], practiceAvailability: 'recognizing' };
}

function delay(ms: number, signal: AbortSignal) {
  return new Promise<void>(resolve => {
    const done = () => {
      window.clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = window.setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
    if (signal.aborted) done();
  });
}

async function poll(signal: AbortSignal, interval: number, refresh: () => Promise<boolean>) {
  const started = Date.now();
  let failures = 0;
  while (!signal.aborted && Date.now() - started < 300000) {
    try {
      if (await refresh()) return;
      failures = 0;
    } catch {
      if (signal.aborted) return;
      if (++failures >= 6) throw new Error('获取进度失败，请刷新查看');
    }
    await delay(Math.min(8000, interval * 2 ** failures), signal);
  }
  if (!signal.aborted) throw new Error('后台任务仍在处理，请刷新查看进度');
}

export async function watchQuestion(id: number, jobId: string | undefined, signal: AbortSignal,
  onUpdate: (q: QuestionItem) => void) {
  let last: QuestionItem | undefined;
  await poll(signal, 1200, async () => {
    const q = await requestJson<QuestionItem>(`/questions/${id}`, { signal });
    if (signal.aborted) return true;
    last = q;
    onUpdate(q);
    if (q.ocrStatus === 'failed' || q.ocrStatus === 'needs_review' || (!q.stem.trim() && q.practiceAvailability === 'calibrate')) return true;
    if (['completed', 'needs_review', 'failed'].includes(q.analysisStatus)) return true;
    if (q.analysisStale && q.analysisStatus === 'pending') {
      if (!jobId) return true;
      const job = await requestJson<JobItem>(`/jobs/${jobId}`, { signal });
      return ['completed', 'needs_review', 'failed'].includes(job.status);
    }
    return false;
  });
  return signal.aborted ? undefined : last;
}

export async function watchBatch(initial: BatchImportResult, signal: AbortSignal, onProgress: (p: BatchProgress) => void) {
  let batch = initial;
  const publish = () => {
    const failed = batch.questions.filter(item => item.status === 'failed').length;
    const completed = failed + batch.questions.filter(item => ['completed', 'needs_review'].includes(item.status)).length;
    onProgress({ ...batch, completed, failed });
    return completed === batch.total;
  };
  if (!publish()) {
    await poll(signal, 1500, async () => {
      batch = await requestJson<BatchImportResult>(`/batch-imports/${initial.batchId}`, { signal });
      return signal.aborted || publish();
    });
  }
  return signal.aborted ? undefined : batch;
}
