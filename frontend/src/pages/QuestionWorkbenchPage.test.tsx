import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import QuestionWorkbenchPage from './QuestionWorkbenchPage';
import type { BatchImportResult, QuestionItem } from '../types';

function response(data: unknown): Response {
  return { ok: true, json: async () => ({ data }) } as Response;
}

function deferredResponse() {
  let resolve!: (value: Response) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<Response>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

const question = (id: number, stem: string): QuestionItem => ({
  id, stem, questionType: 'single_choice', sourceType: 'image', isFavorited: false,
  ocrStatus: 'completed', analysisStatus: 'processing', options: [{ key: 'A', content: '选项' }],
});

let questions: Record<number, QuestionItem>;
let upload: jest.Mock;
let batch: BatchImportResult;

beforeEach(() => {
  jest.useFakeTimers();
  questions = { 1: question(1, '已有题目'), 42: question(42, '新题干'), 43: question(43, '下一题') };
  upload = jest.fn(async () => response({ questionId: 42, jobId: 'ocr-42', status: 'queued' }));
  batch = { batchId: 7, total: 2, questions: [
    { fileIndex: 0, fileName: 'a.png', questionId: 42, status: 'processing' },
    { fileIndex: 1, fileName: 'b.png', questionId: 43, status: 'queued' },
  ] };
  jest.spyOn(global, 'fetch').mockImplementation(async (input, init) => {
    const path = new URL(String(input), 'http://localhost').pathname.replace(/^\/api\/v1/, '');
    if (path === '/questions/import') return upload();
    if (path === '/questions/batch-import' || path === '/batch-imports/7') return response(batch);
    if (path === '/questions') return response([questions[1]]);
    if (path === '/categories/tree') return response({ categories: [], uncategorized: 1 });
    if (path === '/tags') return response([]);
    const match = path.match(/^\/questions\/(\d+)(?:\/(analysis|chat))?$/);
    if (match) {
      const id = Number(match[1]);
      if (match[2] === 'analysis') return response({ id: 9, questionId: id, provider: 'fixture', createdAt: '', content: { answer: 'A', summary: '解析摘要' } });
      if (match[2] === 'chat') return response([]);
      if (init?.signal?.aborted) throw new DOMException('aborted', 'AbortError');
      return response(questions[id]);
    }
    throw new Error(`unexpected request: ${path}`);
  });
});

afterEach(() => {
  cleanup();
  jest.useRealTimers();
  jest.restoreAllMocks();
});

async function openWorkbench() {
  const view = render(<MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}><QuestionWorkbenchPage /></MemoryRouter>);
  await waitFor(() => expect(screen.queryByText('加载中')).not.toBeInTheDocument());
  const input = view.container.querySelector('input[type="file"][multiple]') as HTMLInputElement;
  return { ...view, select: (files = [new File(['fixture'], 'a.png', { type: 'image/png' })]) => fireEvent.change(input, { target: { files } }) };
}

test('restores import after upload and keeps polling fast OCR through analysis completion', async () => {
  const view = await openWorkbench();
  const pending = deferredResponse();
  upload.mockReturnValueOnce(pending.promise);
  view.select();
  expect(screen.getByRole('button', { name: '上传中' })).toBeDisabled();
  await act(async () => pending.resolve(response({ questionId: 42, jobId: 'ocr-42', status: 'queued' })));
  expect(screen.getByRole('button', { name: '导入题目' })).toBeEnabled();
  expect(screen.getByRole('heading', { name: '新题干' })).toBeInTheDocument();
  expect(screen.getAllByText('解析中').length).toBeGreaterThan(0);

  questions[42] = { ...questions[42], analysisStatus: 'needs_review' };
  await act(async () => { jest.advanceTimersByTime(1200); });
  await waitFor(() => expect(screen.getByRole('button', { name: '重新解析' })).toBeEnabled());
  expect(screen.queryByText(/解析已生成|题目已保存|无需手动刷新/)).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: '导入题目' })).toBeEnabled();
});

test('restores import when the upload fails', async () => {
  const view = await openWorkbench();
  const pending = deferredResponse();
  upload.mockReturnValueOnce(pending.promise);
  view.select();
  expect(screen.getByRole('button', { name: '上传中' })).toBeDisabled();
  await act(async () => pending.reject(new Error('上传失败')));
  expect(screen.getByRole('button', { name: '导入题目' })).toBeEnabled();
  expect(screen.getByText('上传失败')).toBeInTheDocument();
});

test('cancelling the previous poll cannot release a new in-flight upload', async () => {
  const view = await openWorkbench();
  view.select();
  await screen.findByRole('heading', { name: '新题干' });
  const pending = deferredResponse();
  upload.mockReturnValueOnce(pending.promise);
  view.select([new File(['second'], 'b.png', { type: 'image/png' })]);
  await act(async () => { await Promise.resolve(); });
  expect(screen.getByRole('button', { name: '上传中' })).toBeDisabled();
  await act(async () => pending.resolve(response({ questionId: 43, jobId: 'ocr-43', status: 'queued' })));
  expect(screen.getByRole('heading', { name: '下一题' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: '导入题目' })).toBeEnabled();
});

test('batch processing progress does not keep the upload button busy', async () => {
  const view = await openWorkbench();
  view.select(['a.png', 'b.png'].map((name) => new File(['fixture'], name, { type: 'image/png' })));
  await screen.findByText('处理中 0/2');
  expect(screen.getByRole('button', { name: '导入题目' })).toBeEnabled();
  batch = { ...batch, questions: batch.questions.map((item, index) => ({ ...item, status: index ? 'failed' : 'completed' })) };
  questions[42] = { ...questions[42], analysisStatus: 'completed' };
  await act(async () => { jest.advanceTimersByTime(1500); });
  await screen.findByText('1/2 张导入失败');
  expect(screen.queryByText(/处理中 \d\/2/)).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: '导入题目' })).toBeEnabled();
});

test('switching questions clears cancelled batch progress', async () => {
  const view = await openWorkbench();
  view.select(['a.png', 'b.png'].map((name) => new File(['fixture'], name, { type: 'image/png' })));
  await screen.findByText('处理中 0/2');
  fireEvent.click(screen.getByRole('button', { name: /全部题目/ }));
  fireEvent.click(await screen.findByText('已有题目'));
  await screen.findByRole('heading', { name: '已有题目' });
  expect(screen.queryByText(/处理中 \d\/2/)).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: '导入题目' })).toBeEnabled();
});
