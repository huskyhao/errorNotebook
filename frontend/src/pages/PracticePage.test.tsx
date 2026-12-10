import React from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { Link, MemoryRouter, Route, Routes } from 'react-router-dom';
import PracticePage from './PracticePage';
import StatsPage from './StatsPage';
import type { QuestionItem } from '../types';

const json = (data: unknown) => ({ ok: true, json: async () => ({ data }) } as Response);
const question = (id: number, patch: Partial<QuestionItem> = {}): QuestionItem => ({
  id, stem: '测试题', questionType: 'single_choice', sourceType: 'image', imagePath: `questions/${id}.png`, isFavorited: false,
  ocrStatus: 'completed', analysisStatus: 'processing', practiceAvailability: 'ready',
  options: [{ key: 'A', content: '甲' }, { key: 'B', content: '乙' }], ...patch,
});

function mockApi(api: (path: string, init: RequestInit | undefined, params: URLSearchParams) => unknown) {
  jest.spyOn(global, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    const path = url.pathname.replace('/api/v1', '');
    const value = await api(path, init, url.searchParams);
    if (value !== undefined) return json(value);
    if (path === '/categories/tree') return json({ categories: [] });
    if (['/questions', '/recommendations/practice', '/practice-sessions'].includes(path)) return json([]);
    throw new Error('unexpected request ' + path);
  });
}

function open(path = '/practice') {
  return render(<MemoryRouter initialEntries={[path]} future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
    <Link to="/practice/2">下一条练习记录</Link>
    <Routes>
      <Route path="/practice/:sessionId?" element={<PracticePage />} />
      <Route path="/stats" element={<StatsPage />} />
    </Routes>
  </MemoryRouter>);
}

afterEach(() => { cleanup(); jest.useRealTimers(); jest.restoreAllMocks(); });

test('accepted imports can be answered during analysis, calibrate missing C, and cancel tracking on exit', async () => {
  jest.useFakeTimers();
  let ready = false, uploads = 0;
  const signals: AbortSignal[] = [];
  mockApi((path, init) => {
    if (path === '/questions/import') return { questionId: ++uploads, status: 'queued', jobId: 'ocr' + uploads };
    if (path === '/questions/1') {
      if (init?.signal) signals.push(init.signal);
      return ready ? question(1, { stem: '代码 x > 0', structureWarnings: ['ocr_code_review_recommended'] })
        : question(1, { stem: '', ocrStatus: 'processing', analysisStatus: 'queued', practiceAvailability: 'recognizing' });
    }
    if (path === '/questions/2') return question(2, { stem: '缺 C 选项', practiceAvailability: 'calibrate',
      analysisStatus: 'needs_review', structureWarnings: ['missing_options_C'] });
  });
  const view = open();
  await screen.findByText('暂无可练习题目，请先导入图片或手动创建题目');
  const input = view.container.querySelector('input[type=file]')!;
  fireEvent.change(input, { target: { files: [new File(['code'], '8.png')] } });
  await screen.findByText('识别中');
  expect(screen.getByRole('button', { name: '导入题目' })).toBeEnabled();
  fireEvent.change(input, { target: { files: [new File(['missing'], '19.png')] } });
  await screen.findByText('题干或选项需校准');
  expect(screen.getByRole('link', { name: '原图对照校准' })).toHaveAttribute('href', '/?questionId=2&calibrate=1');
  ready = true;
  await act(async () => { jest.advanceTimersByTime(1200); });
  fireEvent.click(await screen.findByRole('button', { name: /代码 x > 0/ }));
  expect(screen.getByRole('button', { name: '开始做题 (1 题)' })).toBeEnabled();
  expect(screen.getByText(/请核对代码符号/)).toBeInTheDocument();
  view.unmount();
  expect(signals.length).toBeGreaterThan(0);
  expect(signals.every(s => s.aborted)).toBe(true);
});

test('returning to practice resumes a pending import from the question list', async () => {
  jest.useFakeTimers();
  const pending = question(12, { stem: '', ocrStatus: 'processing', analysisStatus: 'queued', practiceAvailability: 'recognizing' });
  const signals: AbortSignal[] = [];
  let completed = false;
  mockApi((path, init) => {
    if (path === '/questions') return [pending];
    if (path === '/questions/12') {
      signals.push(init!.signal!);
      return completed ? question(12, { stem: '离页后完成识别', analysisStatus: 'processing' }) : pending;
    }
  });
  const initial = open();
  await screen.findByText('识别中');
  expect(signals).toHaveLength(1);
  initial.unmount();
  expect(signals[0].aborted).toBe(true);
  completed = true;
  open();
  await screen.findByRole('button', { name: /离页后完成识别/ });
  expect(signals).toHaveLength(2);
});

test('batch failure keeps successful questions and retries just the failed OCR', async () => {
  let retried = false;
  mockApi(path => {
    const items = [{ questionId: 1, fileName: '公式.png', status: 'completed' }, { questionId: 2, fileName: '重试.png', status: 'failed' }];
    if (path === '/questions/batch-import') return { batchId: 9, total: 2, questions: items };
    if (path === '/questions/1') return question(1, { stem: '幂与地址', analysisStatus: 'needs_review', structureWarnings: ['ocr_math_layout_review_recommended'] });
    if (path === '/questions/2/ocr/retry') { retried = true; return { jobId: 'ocr-2' }; }
    if (path === '/questions/2') return question(2, retried ? { stem: '识别已恢复', analysisStatus: 'completed' } : { ocrStatus: 'failed', practiceAvailability: 'failed' });
  });
  const view = open();
  await screen.findByText('暂无可练习题目，请先导入图片或手动创建题目');
  fireEvent.change(view.container.querySelector('input[type=file]')!, { target: { files: [new File(['a'], '公式.png'), new File(['b'], '重试.png')] } });
  await screen.findByText('1/2 张导入失败 · 重试.png');
  expect(screen.getByRole('button', { name: /幂与地址/ })).toBeEnabled();
  expect(screen.getByText(/请核对公式上下标/)).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '重试识别' }));
  await screen.findByRole('button', { name: /识别已恢复/ });
});

test('history uses the selected detail ID, shows comparison after submit and leaves ungraded accuracy empty', async () => {
  const referenced: number[] = [];
  mockApi((path, init) => {
    if (path === '/questions/8/agent-actions') {
      const { practiceSessionQuestionId } = JSON.parse(String(init?.body));
      referenced.push(practiceSessionQuestionId);
      return { questionId: 8, action: 'study_review', status: 'needs_input', warnings: ['missing_review_basis'] };
    }
    const match = path.match(/^\/practice-sessions\/(1|2)(\/results)?$/);
    if (!match) return;
    const second = match[1] === '2';
    const record = { id: Number(match[1]), status: 'submitted', totalCount: 1, correctCount: 0, gradedCount: second ? 1 : 0, scorePercent: 0,
      questions: [{ id: second ? 62 : 31, orderIndex: 0, question: question(8), status: second ? 'wrong' : 'needs_review',
        isCorrect: second ? false : null, userAnswer: second ? 'B' : 'A', previousAnswer: second ? 'A' : null, mistakeReason: second ? '遗漏边界条件' : null }] };
    return record;
  });
  open('/practice/1');
  await screen.findByText('待核对');
  expect(screen.getByText('—')).toBeInTheDocument();
  expect(screen.queryByText('错误')).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '复盘这次作答' }));
  await screen.findByText('请先生成或更新本题解析。');
  fireEvent.click(screen.getByRole('link', { name: '下一条练习记录' }));
  await screen.findByText('遗漏边界条件');
  expect(screen.getByText('上次作答').parentElement).toHaveTextContent('A');
  expect(screen.getByText('本次作答').parentElement).toHaveTextContent('B');
  fireEvent.click(screen.getByRole('button', { name: '复盘这次作答' }));
  await screen.findByText('请先生成或更新本题解析。');
  expect(referenced).toEqual([31, 62]);
});

test('submitting a draft saves it and retrying a lost submit response reuses that answer', async () => {
  const saved: string[] = [];
  let submissions = 0;
  const item = { id: 7, orderIndex: 0, status: 'unanswered', question: question(4, { questionType: 'fill_blank' }) };
  mockApi((path, init) => {
    if (path === '/practice-sessions/7') return { id: 7, status: 'in_progress', totalCount: 1, questions: [item] };
    if (path === '/practice-sessions/7/answer') { saved.push(JSON.parse(String(init?.body)).userAnswer); return {}; }
    if (path === '/practice-sessions/7/submit') {
      if (++submissions === 1) throw new Error('交卷响应丢失');
      return { id: 7, status: 'submitted', correctCount: 0, gradedCount: 0, totalCount: 1,
        questions: [{ ...item, status: 'needs_review', userAnswer: '64' }] };
    }
  });
  open('/practice/7');
  fireEvent.change(await screen.findByPlaceholderText('输入填空答案'), { target: { value: '64' } });
  fireEvent.click(screen.getByRole('button', { name: '提交批改' }));
  await screen.findByText('交卷响应丢失');
  expect(screen.getByPlaceholderText('输入填空答案')).toHaveValue('64');
  fireEvent.click(screen.getByRole('button', { name: '提交批改' }));
  await screen.findByText('待核对');
  expect(saved).toEqual(['64']);
  expect(submissions).toBe(2);
});

test('pausing saves drafts from multiple questions and reopens the same unfinished practice', async () => {
  const sessions = [
    { id: 17, name: '算法复习', status: 'in_progress', createdAt: '2026-12-10', totalCount: 3, correctCount: 0, gradedCount: 0 },
    { id: 18, name: '已交卷的练习', status: 'submitted', createdAt: '2026-12-09', totalCount: 3, correctCount: 2, gradedCount: 3 },
  ];
  const items = ['fill_blank', 'multiple_choice', 'single_choice'].map((questionType, orderIndex) => ({
    id: 50 + orderIndex, orderIndex, status: 'unanswered', userAnswer: '',
    question: question(10 + orderIndex, { questionType, stem: `练习题 ${orderIndex + 1}` }),
  }));
  const mutations: string[] = [];
  const answerWrites: number[] = [];
  let failSecondSave = true;
  mockApi((path, init, params) => {
    if (init?.method === 'POST') mutations.push(path);
    if (path === '/practice-sessions') {
      return sessions.filter(session => session.status === params.get('status'));
    }
    if (path === '/practice-sessions/17') {
      return { ...sessions[0], questions: items.map(item => ({ ...item })) };
    }
    if (path === '/practice-sessions/17/answer') {
      const { orderIndex, userAnswer } = JSON.parse(String(init?.body));
      answerWrites.push(orderIndex);
      if (orderIndex === 1 && failSecondSave) {
        failSecondSave = false;
        throw new Error('第二题保存失败');
      }
      items[orderIndex] = { ...items[orderIndex], status: 'answered', userAnswer };
      return {};
    }
  });
  open('/practice/17');
  fireEvent.change(await screen.findByPlaceholderText('输入填空答案'), { target: { value: '64' } });
  fireEvent.click(screen.getByRole('button', { name: '下一题' }));
  fireEvent.click(screen.getByRole('button', { name: /A.*甲/ }));
  fireEvent.click(screen.getByRole('button', { name: /B.*乙/ }));
  fireEvent.click(screen.getByRole('button', { name: '保存并退出' }));

  await screen.findByText(/第二题保存失败/);
  expect(screen.getByText('第 2 / 3 题')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: /B.*乙/ })).toHaveClass('is-selected');
  expect(items[0].userAnswer).toBe('64');
  fireEvent.click(screen.getByRole('button', { name: '保存并退出' }));

  const resume = await screen.findByRole('link', { name: /算法复习/ });
  expect(resume).toHaveAccessibleName(/继续练习/);
  expect(resume).toHaveAttribute('href', '/practice/17');
  expect(screen.queryByRole('link', { name: /已交卷的练习/ })).not.toBeInTheDocument();
  fireEvent.click(resume);
  await screen.findByText('第 3 / 3 题');
  expect(items.map(item => item.userAnswer)).toEqual(['64', 'A,B', '']);
  expect(items[2].status).toBe('unanswered');
  fireEvent.click(screen.getByRole('button', { name: '1' }));
  expect(screen.getByPlaceholderText('输入填空答案')).toHaveValue('64');
  expect(answerWrites).toEqual([0, 1, 1]);
  expect(new Set(mutations)).toEqual(new Set(['/practice-sessions/17/answer']));
});

test.each([
  { statuses: ['answered', 'skipped', 'skipped'], expected: 2 },
  { statuses: ['answered', 'answered', 'answered'], expected: 3 },
])('restores question $expected when a session contains $statuses', async ({ statuses, expected }) => {
  mockApi(path => {
    if (path === '/practice-sessions/19') return {
      id: 19, status: 'in_progress', totalCount: statuses.length,
      questions: statuses.map((status, i) => ({
        id: 60 + i, orderIndex: i, status, question: question(20 + i), userAnswer: status === 'answered' ? 'B' : null,
      })),
    };
  });
  open('/practice/19');
  await screen.findByText(`第 ${expected} / 3 题`);
  if (statuses[expected - 1] === 'answered') {
    expect(screen.getByRole('button', { name: /B.*乙/ })).toHaveClass('is-selected');
  } else {
    expect(screen.getByText('已跳过')).toBeInTheDocument();
  }
});

test('resumed questions use consecutive display numbers and preserve the stored answer index', async () => {
  const writes: number[] = [];
  mockApi((path, init) => {
    if (path === '/practice-sessions/12') return { id: 12, status: 'in_progress',
      questions: [{ id: 34, orderIndex: 2, status: 'unanswered', question: question(9) }] };
    if (path === '/practice-sessions/12/answer') { writes.push(JSON.parse(String(init?.body)).orderIndex); return {}; }
  });
  open('/practice/12');
  await screen.findByText('第 1 / 1 题');
  fireEvent.click(screen.getByRole('button', { name: /A.*甲/ }));
  await screen.findByText('已作答');
  expect(writes).toEqual([2]);
});

test('an old resume link with all questions deleted leads back to practice', async () => {
  mockApi(path => path === '/practice-sessions/12' ? { id: 12, status: 'in_progress', questions: [] } : undefined);
  open('/practice/12');
  fireEvent.click(await screen.findByRole('link', { name: '返回做题页' }));
  await screen.findByRole('heading', { name: '做题模式' });
});

test('stats keeps the due total visible when no due questions are ready', async () => {
  mockApi(path => {
    if (path === '/questions') return [question(1, { practiceAvailability: 'calibrate' })];
    if (path === '/recommendations/practice') return [{ key: 'today_review', count: 0, totalCount: 1, questionIds: [] }];
  });
  open('/stats');
  const tile = await screen.findByRole('button', { name: /今日待复习/ });
  expect(tile).toBeDisabled();
  expect(within(tile).getByText('1')).toBeInTheDocument();
  expect(within(tile).getByText('到期题目暂不可作答')).toBeInTheDocument();
});

test.each([0, 3, 12])('stats shows %i due and opens only the recommended set', async due => {
  const ids = Array.from({ length: Math.min(due, 8) }, (_, i) => i + 1);
  const submitted: number[][] = [];
  mockApi((path, init) => {
    if (path === '/questions') return [question(1)];
    if (path === '/recommendations/practice') return [{ key: 'today_review', title: '今日复习', count: ids.length, totalCount: due, questionIds: ids }];
    if (path === '/practice-sessions' && init?.method === 'POST') {
      submitted.push(JSON.parse(String(init.body)).questionIds);
      return { id: 9 };
    }
    if (path === '/practice-sessions') return [{ id: 5, status: 'submitted', createdAt: '2026-11-20', totalCount: 5, correctCount: 1, gradedCount: 2 }];
    if (path === '/practice-sessions/9') return { id: 9, status: 'in_progress', questions: ids.map((id, i) => ({
      id, orderIndex: i, status: 'unanswered', question: question(id),
    })) };
  });
  open('/stats');
  const tile = await screen.findByRole('button', { name: /今日待复习/ });
  expect(within(tile).getByText(String(due))).toBeInTheDocument();
  expect(screen.getByText('50%')).toBeInTheDocument();
  if (!due) { expect(tile).toBeDisabled(); return; }
  fireEvent.click(tile);
  await screen.findByText(`第 1 / ${ids.length} 题`);
  expect(submitted).toEqual([ids]);
  expect(screen.queryByText('上次作答')).not.toBeInTheDocument();
});
