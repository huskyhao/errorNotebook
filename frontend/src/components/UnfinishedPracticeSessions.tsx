import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import type { PracticeSessionListItem } from '../types';
import { formatTime, requestJson } from '../utils';

export default function UnfinishedPracticeSessions() {
  const [sessions, setSessions] = useState<PracticeSessionListItem[]>([]);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setFailed(false);
    requestJson<PracticeSessionListItem[]>('/practice-sessions?status=in_progress', { signal: controller.signal })
      .then(items => {
        if (!controller.signal.aborted) setSessions(items.filter(item => item.status === 'in_progress'));
      })
      .catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [attempt]);

  if (!failed && !sessions.length) return null;
  return (
    <section className="unfinished-practice" aria-labelledby="unfinished-practice-heading">
      <h2 id="unfinished-practice-heading">未完成的练习</h2>
      {failed && <div role="alert">未能加载练习记录。 <button className="text-button" onClick={() => setAttempt(n => n + 1)}>重试加载</button></div>}
      <ul>
        {sessions.map(item => (
          <li key={item.id}>
            <Link to={`/practice/${item.id}`}>
              <span><strong>{item.name}</strong><small>{formatTime(item.createdAt)} · {item.answeredCount == null ? `共 ${item.totalCount} 题` : `已答 ${item.answeredCount} / ${item.totalCount} 题`}</small></span>
              <span className="unfinished-practice-action">继续练习</span>
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}
