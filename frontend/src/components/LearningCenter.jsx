import { useEffect, useState } from 'react';
import { apiFetch } from '../api.js';
import { formatDateTime as formatDate } from '../timeFormat.js';

function UnansweredRow({ item, onDismiss, onTeach }) {
  // HR's own manual reply to this candidate, pre-filled so teaching the bot
  // is one click (edit first if it was personal to that candidate).
  const [answer, setAnswer] = useState(item.suggested_answer || '');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);

  async function submit() {
    if (!answer.trim()) return;
    setSaving(true);
    setError(null);
    try {
      await onTeach(item, answer.trim());
      setAnswer('');
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <tr>
      <td>{formatDate(item.ts)}</td>
      <td style={{ textTransform: 'capitalize' }}>{item.channel}</td>
      <td>{item.question}</td>
      <td>
        {item.suggested_answer && (
          <p className="muted" style={{ margin: '0 0 4px', fontSize: 11.5 }}>
            ✨ Filled from HR's reply in the chat - check it's general (not personal to this candidate), then Save &amp; Teach.
          </p>
        )}
        <textarea
          rows={2}
          value={answer}
          onChange={(e) => setAnswer(e.target.value)}
          placeholder="Teach the bot the right answer…"
          style={{ width: '100%', minWidth: 220 }}
        />
        {error && <p className="status-line error" style={{ margin: '4px 0 0' }}>{error}</p>}
      </td>
      <td>
        <div className="button-row" style={{ marginTop: 0 }}>
          <button onClick={submit} disabled={saving || !answer.trim()}>
            {saving ? 'Saving…' : 'Save & Teach'}
          </button>
          <button className="secondary" onClick={() => onDismiss(item.id)} disabled={saving}>
            Dismiss
          </button>
        </div>
      </td>
    </tr>
  );
}

export default function LearningCenter() {
  const [unanswered, setUnanswered] = useState([]);
  const [faqs, setFaqs] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);

  function load() {
    setLoading(true);
    setError(null);
    Promise.all([apiFetch('/admin/learning/unanswered'), apiFetch('/admin/learning/faqs')])
      .then(([u, f]) => {
        setUnanswered(u.questions);
        setFaqs(f.faqs);
      })
      .catch((err) => setError(err.message))
      .finally(() => setLoading(false));
  }

  useEffect(load, []);

  async function handleDismiss(id) {
    await apiFetch(`/admin/learning/unanswered/${id}/dismiss`, { method: 'POST' });
    load();
  }

  async function handleTeach(item, answer) {
    await apiFetch('/admin/learning/faqs', {
      method: 'POST',
      body: JSON.stringify({ question: item.question, answer, resolveQuestionId: item.id }),
    });
    load();
  }

  async function handleDeleteFaq(id) {
    await apiFetch(`/admin/learning/faqs/${id}`, { method: 'DELETE' });
    load();
  }

  return (
    <>
      <div className="card">
        <h2 style={{ marginTop: 0 }}>Unanswered Questions {unanswered.length > 0 && `(${unanswered.length})`}</h2>
        {loading && <p className="muted">Loading…</p>}
        {error && <p className="status-line error">{error}</p>}
        {!loading && !error && (
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th>When</th>
                  <th>Channel</th>
                  <th>Question</th>
                  <th style={{ minWidth: 240 }}>Teach the answer</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {unanswered.length === 0 && (
                  <tr>
                    <td colSpan={5} className="muted">Nothing pending — the bot has an answer for everything asked so far.</td>
                  </tr>
                )}
                {unanswered.map((item) => (
                  <UnansweredRow key={item.id} item={item} onDismiss={handleDismiss} onTeach={handleTeach} />
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div className="card">
        <h2 style={{ marginTop: 0 }}>Learned Answers ({faqs.length})</h2>
        {!loading && !error && (
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th>Question</th>
                  <th>Answer</th>
                  <th>Added</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {faqs.length === 0 && (
                  <tr>
                    <td colSpan={4} className="muted">No taught answers yet.</td>
                  </tr>
                )}
                {faqs.map((faq) => (
                  <tr key={faq.id}>
                    <td>{faq.question}</td>
                    <td>{faq.answer}</td>
                    <td>{formatDate(faq.created_at)}</td>
                    <td>
                      <button className="secondary" onClick={() => handleDeleteFaq(faq.id)}>Remove</button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </>
  );
}
