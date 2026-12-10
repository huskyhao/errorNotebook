import React, { useEffect, useMemo, useState } from 'react';
import { analysisStatusLabel, cx, ocrStatusLabel, questionTypeLabel, QUESTION_TYPE_OPTIONS } from '../utils';
import type { QuestionItem, AnalysisItem, DetailOption, AnalysisSection, CategoryTreeNode, TagItem, OptionItem } from '../types';
import {
  ChevronLeftIcon,
  ChevronRightIcon,
  ChevronUpIcon,
  ChevronDownIcon,
  EditIcon,
  RefreshIcon,
  CheckIcon,
  ChainIcon,
  CompassIcon,
  AlertTriangleIcon,
  DocumentIcon,
} from './icons';
import FavoriteButton from './FavoriteButton';
import CategorySelector from './CategorySelector';
import TagEditor from './TagEditor';
import MarkdownRenderer from './MarkdownRenderer';
import SourceImage from './SourceImage';

interface DetailPanelProps {
  saving?: boolean;
  calibrationError?: string;
  notesContent?: React.ReactNode;
  question: QuestionItem | null;
  analysis: AnalysisItem | null;
  editing: boolean;
  setEditing: (value: boolean) => void;
  draftStem: string;
  setDraftStem: (value: string) => void;
  draftAnswer: string;
  setDraftAnswer: (value: string) => void;
  draftQuestionType: string;
  setDraftQuestionType: (value: string) => void;
  draftOptions: OptionItem[];
  setDraftOptions: (value: OptionItem[]) => void;
  onSaveQuestion: (confirmAnswer: boolean) => void;
  onRetryOCR: () => void;
  onRetryAnalysis: () => void;
  detailOpen: boolean;
  onToggleDetail: () => void;
  showAnswer: boolean;
  userSelectedOption: string | null;
  onSelectOption: (key: string) => void;
  onSubmitTextAnswer: (answer: string) => void;
  onToggleAnswer: () => void;
  submittingAnswer: boolean;
  categories: CategoryTreeNode[];
  allTags: TagItem[];
  onToggleFavorite: () => void;
  onCategoryChange: (categoryId: number | null) => void;
  onTagsChange: (tagIds: number[]) => void;
}

export default function DetailPanel({
  saving = false,
  calibrationError,
  notesContent,
  question,
  analysis,
  editing,
  setEditing,
  draftStem,
  setDraftStem,
  draftAnswer,
  setDraftAnswer,
  draftQuestionType,
  setDraftQuestionType,
  draftOptions,
  setDraftOptions,
  onSaveQuestion,
  onRetryOCR,
  onRetryAnalysis,
  detailOpen,
  onToggleDetail,
  showAnswer,
  userSelectedOption,
  onSelectOption,
  onSubmitTextAnswer,
  onToggleAnswer,
  submittingAnswer,
  categories,
  allTags,
  onToggleFavorite,
  onCategoryChange,
  onTagsChange,
}: DetailPanelProps) {
  const [practiceTextAnswer, setPracticeTextAnswer] = useState('');
  const [confirmAnswer, setConfirmAnswer] = useState(false);
  useEffect(() => { setConfirmAnswer(false); }, [editing, question?.id]);
  const waitingForOCR = !!question && !question.stem.trim() && ['queued', 'processing', 'pending'].includes(question.ocrStatus);
  const manualAnalysisPending = question?.parseSource === 'manual_corrected' && question.analysisStatus === 'pending';

  useEffect(() => {
    setPracticeTextAnswer(question?.userAnswer ?? '');
  }, [question?.id, question?.userAnswer]);
  const [expandedSections, setExpandedSections] = useState<Record<string, boolean>>({
    steps: true,
    options: false,
    pitfalls: false,
  });

  function toggleSection(key: string) {
    setExpandedSections((prev) => ({ ...prev, [key]: !prev[key] }));
  }

  const questionType = question?.questionType ?? '';
  const textQuestion = ['fill_blank', 'subjective', 'short_answer', 'essay', 'calculation'].includes(questionType);
  const draftTextQuestion = ['fill_blank', 'subjective', 'short_answer', 'essay', 'calculation'].includes(draftQuestionType);
  const multiChoice = questionType === 'multiple_choice';
  const displayOptions = useMemo(() => (
    questionType === 'true_false' && !(question?.options?.length)
      ? [{ key: 'true', content: '正确' }, { key: 'false', content: '错误' }]
      : (question?.options ?? [])
  ), [question?.options, questionType]);
  const optionCount = question?.options?.length ?? 0;
  const selectedAnswers = useMemo(() => new Set((userSelectedOption ?? '').split(',').map((value) => value.trim()).filter(Boolean)), [userSelectedOption]);
  const correctAnswers = useMemo(() => new Set((question?.referenceAnswer ?? '').split(/[,，、;；\s]+/).map((value) => value.trim()).filter(Boolean)), [question?.referenceAnswer]);

  const detailOptions: DetailOption[] = useMemo(
    () =>
      displayOptions.map((option) => ({
        key: option.key,
        content: option.content,
        isCorrect: showAnswer && correctAnswers.has(option.key),
        isWrong: showAnswer && correctAnswers.size > 0 && selectedAnswers.has(option.key) && !correctAnswers.has(option.key),
      })),
    [correctAnswers, displayOptions, selectedAnswers, showAnswer],
  );

  const analysisSections: AnalysisSection[] = useMemo(() => {
    const content = analysis?.content;
    return [
      {
        key: 'steps',
        title: '步骤拆解',
        icon: <ChainIcon />,
        expanded: expandedSections['steps'] ?? true,
        body: (
          <>
            {(content?.steps ?? []).map((item, index) => (
              <p key={`${index}-${item}`}>{item}</p>
            ))}
            {!content?.steps?.length ? <p>暂无步骤</p> : null}
          </>
        ),
      },
      {
        key: 'options',
        title: optionCount ? '选项分析' : '答案核对',
        icon: <CompassIcon />,
        expanded: expandedSections['options'] ?? false,
        body: (
          <>
            {Object.entries(content?.optionAnalysis ?? {}).map(([key, value]) => (
              <p key={key}>
                <span className="analysis-highlight">{key}：</span>
                {value}
              </p>
            ))}
            {!Object.keys(content?.optionAnalysis ?? {}).length ? <p>暂无选项分析</p> : null}
          </>
        ),
      },
      {
        key: 'answer-details',
        title: '答案与评分要点',
        icon: <DocumentIcon />,
        expanded: expandedSections['answer-details'] ?? true,
        body: (
          <>
            {(content?.blankAnswers ?? []).map((item, index) => <p key={`blank-${index}`}><span className="analysis-highlight">第 {index + 1} 空：</span>{item}</p>)}
            {(content?.scoringPoints ?? []).map((item) => <p key={`score-${item}`}><span className="analysis-highlight">得分点：</span>{item}</p>)}
            {(content?.rubric ?? []).map((item) => <p key={`rubric-${item}`}><span className="analysis-highlight">评分依据：</span>{item}</p>)}
          </>
        ),
      },
      {
        key: 'pitfalls',
        title: '易错点',
        icon: <AlertTriangleIcon />,
        expanded: expandedSections['pitfalls'] ?? false,
        body: (
          <>
            {(content?.pitfalls ?? []).map((item) => (
              <p key={item}>{item}</p>
            ))}
            {!content?.pitfalls?.length ? <p>暂无易错点</p> : null}
          </>
        ),
      },
    ].filter((section) => section.key !== 'answer-details' || !!(content?.blankAnswers?.length || content?.scoringPoints?.length || content?.rubric?.length));
  }, [analysis, expandedSections, optionCount]);

  const structureNotices = useMemo(() => {
    const warnings = question?.structureWarnings ?? [];
    const notices: string[] = [];
    if (warnings.includes('options_incomplete') || warnings.some((item) => item.startsWith('missing_options_'))) {
      notices.push('选项可能缺失，请校准');
    }
    if (warnings.includes('llm_refine_failed') || warnings.includes('llm_refine_unavailable')) {
      notices.push('题面待校准');
    }
    if (warnings.includes('ocr_low_confidence') || (question?.qualityStatus === 'needs_review' && warnings.length === 0)) {
      notices.push('识别结果待核对');
    }
    if (warnings.includes('ocr_code_review_recommended')) {
      notices.push('请核对代码字符与指针');
    }
    if (warnings.includes('ocr_math_layout_review_recommended')) {
      notices.push('请核对公式和上下标');
    }
    if (question?.practiceAvailability === 'calibrate' && !notices.length) {
      notices.push('题干或选项需校准');
    }
    return Array.from(new Set(notices));
  }, [question?.qualityStatus, question?.structureWarnings, question?.practiceAvailability]);

  function resetQuestionDraft() {
    setDraftStem(question?.stem ?? '');
    setDraftAnswer(question?.correctAnswer ?? '');
    setDraftQuestionType(question?.questionType ?? 'subjective');
    setDraftOptions([...(question?.options ?? [])].sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0)));
    setPracticeTextAnswer(question?.userAnswer ?? '');
  }

  function updateDraftOption(index: number, patch: Partial<OptionItem>) {
    setDraftOptions(draftOptions.map((item, idx) => (idx === index ? { ...item, ...patch } : item)));
  }

  function addDraftOption() {
    const existingKeys = new Set(draftOptions.map((item) => item.key.trim().toUpperCase()));
    const nextKey = ['A', 'B', 'C', 'D', 'E', 'F'].find((key) => !existingKeys.has(key)) ?? String.fromCharCode(65 + draftOptions.length);
    setDraftOptions([...draftOptions, { key: nextKey, content: '', sortOrder: draftOptions.length + 1 }]);
  }

  function removeDraftOption(index: number) {
    setDraftOptions(draftOptions.filter((_, idx) => idx !== index).map((item, idx) => ({ ...item, sortOrder: idx + 1 })));
  }

  return (
    <aside className={cx('panel panel--detail', !detailOpen && 'collapsed')} aria-label="题目详情">
      <div className="panel-reveal">
        <button
          className="panel-toggle"
          type="button"
          aria-label="展开题目详情"
          onClick={onToggleDetail}
        >
          <ChevronLeftIcon size={16} />
        </button>
      </div>
      <div className="detail-layout">
        <header className="section-header">
          <div className="section-title">
            <h2>题目详情</h2>
            <button
              className="panel-toggle"
              type="button"
              aria-label="收起题目详情"
              onClick={onToggleDetail}
            >
              <ChevronRightIcon size={16} />
            </button>
          </div>
          <div className="detail-actions">
            {question && (
              <FavoriteButton isFavorited={question.isFavorited} onToggle={onToggleFavorite} />
            )}
            <button
              className={cx('outline-button', !showAnswer && 'is-highlight')}
              type="button"
              onClick={onToggleAnswer}
              disabled={!question || (showAnswer && !!question.practiceAvailability && question.practiceAvailability !== 'ready')}
            >
              {showAnswer ? <EditIcon size={12} /> : <RefreshIcon size={12} />}
              {showAnswer ? '重新练习' : '查看答案'}
            </button>
            <button
              className="outline-button"
              type="button"
              disabled={!question || !showAnswer || saving}
              onClick={() => {
                setEditing(!editing);
                resetQuestionDraft();
              }}
            >
              <EditIcon size={12} />
              {editing ? '取消' : '编辑'}
            </button>
            <button className="filled-button" type="button" onClick={() => onSaveQuestion(confirmAnswer)} disabled={!question || !editing || saving}>
              <CheckIcon size={12} />
              {saving ? '保存中…' : '保存'}
            </button>
          </div>
        </header>

        <div className="detail-scroll">
          <section className="question-sheet">
            <div className="sheet-meta-row">
              <div className="sheet-meta-primary">
                <span className="meta-caption">题型</span>
                <span className="tag tag--type">{questionTypeLabel(question?.questionType)}</span>
                {question?.qualityStatus === 'needs_review' ? <span className="tag tag--review">待校准</span> : null}
              </div>
              <div className="sheet-status-group" aria-label="题目处理状态">
                <span className="status-pill">{question?.parseSource === 'manual_corrected' ? '已校准' : question?.ocrStatus ? ocrStatusLabel(question.ocrStatus) : '待识别'}</span>
                <span className={cx('status-pill', question?.analysisStatus === 'completed' && !question.analysisStale && !analysis?.isStale && 'is-success')}>
                  {question?.ocrStatus === 'failed' ? '等待识别恢复' : question?.analysisStale || analysis?.isStale ? '解析待更新' : analysisStatusLabel(question?.analysisStatus)}
                </span>
                {question?.ocrStatus === 'failed' && question.imagePath ? (
                  <button className="text-button" type="button" onClick={onRetryOCR}>重试识别</button>
                ) : null}
                {question?.analysisStatus === 'failed' ? (
                  <button className="text-button" type="button" onClick={onRetryAnalysis}>重试解析</button>
                ) : null}
              </div>
            </div>

            <div className="detail-taxonomy">
              <div className="taxonomy-field taxonomy-field--category">
                <CategorySelector
                  categories={categories}
                  currentCategoryId={question?.categoryId}
                  onChange={onCategoryChange}
                />
              </div>
              <div className="taxonomy-field taxonomy-field--tags">
                <TagEditor
                  questionTags={question?.tags ?? []}
                  allTags={allTags}
                  onTagsChange={onTagsChange}
                />
              </div>
            </div>

            {structureNotices.length > 0 ? (
              <div className="structure-warning-panel" aria-label="OCR 结构化提示">
                <AlertTriangleIcon size={14} />
                <div>
                  {structureNotices.map((notice) => (
                    <p key={notice}>{notice}</p>
                  ))}
                  {question?.practiceAvailability === 'calibrate' && <button type="button" className="text-button" onClick={() => {
                    resetQuestionDraft(); setEditing(true);
                  }}>原图对照校准</button>}
                  {question?.structureConfidence != null ? <span>识别置信度：{Math.round(question.structureConfidence * 100)}%</span> : null}
                </div>
              </div>
            ) : null}

            {question?.analysisStale || analysis?.isStale ? <div className="structure-warning-panel" role="status">
              <div><p>题面已校准，已有解析可能已过期，尚未基于当前题面更新。</p>
              <button type="button" className="text-button" onClick={onRetryAnalysis}>重新解析当前题目</button></div>
            </div> : null}

            <div className="detail-copy">
              {editing ? (
                <div className="calibration-dialog" role="dialog" aria-modal="true" aria-label="原图对照校准" onKeyDown={event => {
                  if (event.key === 'Escape' && !saving) { event.preventDefault(); resetQuestionDraft(); setEditing(false); }
                  if (event.key === 'Tab') {
                    const controls = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), summary'));
                    const first = controls[0], last = controls[controls.length - 1];
                    if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
                    else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
                  }
                }}>
                  <header className="source-image-toolbar"><h2>原图对照校准</h2><div className="note-actions">
                    <button autoFocus type="button" className="outline-button" disabled={saving} onClick={() => { resetQuestionDraft(); setEditing(false); }}>取消校准</button>
                    <button type="button" className="filled-button" disabled={saving} onClick={() => onSaveQuestion(confirmAnswer)}>{saving ? '保存中…' : '保存校准'}</button>
                  </div></header>
                  <p>修改题干、题型、选项或答案后，已有解析可能需要更新。保存不会自动调用模型。</p>
                  {structureNotices.length ? <div className="structure-warning-panel">{structureNotices.join('；')}</div> : null}
                  {calibrationError ? <p role="alert">{calibrationError}</p> : null}
                  <div className="calibration-columns">
                    <div className="calibration-evidence">
                      {question?.imagePath ? <SourceImage key={question.id} questionId={question.id} /> : <p>本题无原图，可直接编辑校准。</p>}
                      <details><summary>原始 OCR 文本（只读）</summary><pre className="note-source">{question?.rawOcrText ?? '暂无 OCR 内容'}</pre></details>
                    </div>
                <div className="edit-form">
                  <label className="form-field">
                    <span className="form-label">题干</span>
                    <textarea className="form-input form-textarea" value={draftStem} onChange={(e) => setDraftStem(e.target.value)} />
                  </label>
                  <label className="form-field">
                    <span className="form-label">题型</span>
                    <select className="form-input" value={draftQuestionType} onChange={(e) => setDraftQuestionType(e.target.value)}>
                      {QUESTION_TYPE_OPTIONS.map((type) => (
                        <option key={type} value={type}>{questionTypeLabel(type)}</option>
                      ))}
                    </select>
                  </label>
                  <label className="form-field">
                    <span className="form-label">正确答案</span>
                    {draftTextQuestion ? (
                      <textarea className="form-input form-textarea" rows={8} value={draftAnswer} onChange={(e) => setDraftAnswer(e.target.value)} />
                    ) : (
                      <input className="form-input" value={draftAnswer} onChange={(e) => setDraftAnswer(e.target.value)} />
                    )}
                  </label>
                  {draftAnswer.trim() && draftAnswer === question?.correctAnswer ? <label>
                    <input type="checkbox" checked={confirmAnswer} onChange={e => setConfirmAnswer(e.target.checked)} /> 确认此答案适用于当前题面
                  </label> : null}
                  <div className="form-field">
                    <div className="option-edit-header">
                      <span className="form-label">选项</span>
                      <button className="text-button" type="button" onClick={addDraftOption}>新增选项</button>
                    </div>
                    <div className="option-edit-list">
                      {draftOptions.map((option, index) => (
                        <div className="option-edit-row" key={`${index}-${option.sortOrder ?? index}`}>
                          <input
                            className="form-input option-key-input"
                            value={option.key}
                            onChange={(e) => updateDraftOption(index, { key: e.target.value })}
                            aria-label={`选项 ${index + 1} 标识`}
                          />
                          <input
                            className="form-input"
                            value={option.content}
                            onChange={(e) => updateDraftOption(index, { content: e.target.value })}
                            aria-label={`选项 ${index + 1} 内容`}
                          />
                          <button className="text-button" type="button" onClick={() => removeDraftOption(index)}>删除</button>
                        </div>
                      ))}
                      {draftOptions.length === 0 ? <div className="empty-state">暂无选项</div> : null}
                    </div>
                  </div>
                </div>
                  </div>
                </div>
              ) : (
                <p>{question?.stem ?? '未选择题目'}</p>
              )}
            </div>

            {!editing && !showAnswer && textQuestion ? (
              <div className="practice-text-answer">
                {questionType === 'fill_blank' ? (
                  <input value={practiceTextAnswer} onChange={(event) => setPracticeTextAnswer(event.target.value)} placeholder="按空位顺序填写答案" />
                ) : (
                  <textarea value={practiceTextAnswer} onChange={(event) => setPracticeTextAnswer(event.target.value)} placeholder="输入你的答案" rows={6} />
                )}
                <button className="primary-button" type="button" disabled={submittingAnswer || !practiceTextAnswer.trim()} onClick={() => onSubmitTextAnswer(practiceTextAnswer)}>
                  {submittingAnswer ? '提交中...' : '提交答案'}
                </button>
              </div>
            ) : !editing ? <div className="option-list">
              {detailOptions.map((option) => (
                <div
                  key={option.key}
                  className={cx(
                    'option-card',
                    !showAnswer && 'is-practice',
                    option.isCorrect && 'is-correct',
                    option.isWrong && 'is-wrong',
                    !showAnswer && userSelectedOption === option.key && 'is-selected',
                  )}
                  onClick={() => {
                    if (!showAnswer && !submittingAnswer) onSelectOption(option.key);
                  }}
                  role={!showAnswer ? 'button' : undefined}
                  tabIndex={!showAnswer ? 0 : undefined}
                  onKeyDown={(e) => {
                    if (!showAnswer && (e.key === 'Enter' || e.key === ' ')) {
                      e.preventDefault();
                      if (!submittingAnswer) onSelectOption(option.key);
                    }
                  }}
                >
                  <span className="option-letter">{option.key}.</span>
                  <span>{option.content}</span>
                  {option.isCorrect ? <CheckIcon size={14} /> : null}
                  {option.isWrong ? <span style={{ color: '#f07b7b', fontSize: 12, marginLeft: 4 }}>你的选择</span> : null}
                </div>
              ))}
              {!detailOptions.length ? <div className="empty-state">暂无选项</div> : null}
              {multiChoice && detailOptions.length ? <div className="empty-state">可选择多个选项，点击后会保存当前组合</div> : null}
              {submittingAnswer ? <div className="empty-state">提交中...</div> : null}
            </div> : null}

            {showAnswer && (
              <div className={cx('answer-row', textQuestion && 'answer-row--long')}>
                <span>正确答案</span>
                {textQuestion ? (
                  <div className="answer-row-content">
                    <MarkdownRenderer content={question?.referenceAnswer || '待核对'} />
                  </div>
                ) : <strong>{question?.referenceAnswer || '待核对'}</strong>}
              </div>
            )}
          </section>

          {showAnswer && (
          <>
          <section className="analysis-panel">
            <h3 className="analysis-panel-title">解析</h3>
            {analysis?.isStale ? <p className="structure-warning-panel">以下是校准前的历史解析，请核对后使用。</p> : null}
            {!analysis && question?.ocrStatus === 'failed' ? (
              <div className="analysis-placeholder" role="alert">{question.imagePath ? '识别失败，请重试或校准' : '原图未保存，请重新导入图片或手动校准。'}</div>
            ) : null}
            {!analysis && question?.ocrStatus !== 'failed' && ['queued', 'processing', 'pending'].includes(question?.analysisStatus ?? '') ? (
              <div className="analysis-placeholder" role="status">{manualAnalysisPending ? '待解析' : waitingForOCR ? '识别中' : '解析中'}</div>
            ) : null}
            {analysis ? analysisSections.map((section) => (
              <article key={section.key} className="accordion">
                <header
                  className="accordion-header"
                  role="button"
                  tabIndex={0}
                  onClick={() => toggleSection(section.key)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      toggleSection(section.key);
                    }
                  }}
                >
                  <div className="accordion-title">
                    {section.icon}
                    <span>{section.title}</span>
                  </div>
                  {section.expanded ? <ChevronUpIcon size={12} /> : <ChevronDownIcon size={12} />}
                </header>
                {section.expanded ? <div className="accordion-panel">{section.body}</div> : null}
              </article>
            )) : null}
            {!analysis && !['queued', 'processing', 'pending'].includes(question?.analysisStatus ?? '') ? <div className="analysis-placeholder">暂无解析</div> : null}
          </section>
          </>
          )}

          {showAnswer && notesContent}
          {showAnswer && !editing && question?.imagePath ? <details className="source-image-details"><summary>查看题目原图（可能含答案）</summary><SourceImage key={question.id} questionId={question.id} /></details> : null}
          {(showAnswer || editing) ? <section className="ocr-panel">
            <span className="ocr-label">OCR 原文</span>
            <div className="ocr-dropzone">
              <div className="ocr-dropzone-inner">
                <DocumentIcon size={20} />
                <span>{question?.rawOcrText ?? '暂无 OCR 内容'}</span>
              </div>
            </div>
          </section> : null}
        </div>
      </div>
    </aside>
  );
}
