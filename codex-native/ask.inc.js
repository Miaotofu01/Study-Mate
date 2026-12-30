// Supplied as the sidecar's first script, /preload.js. This bridge has no
// access to the chat window. It only saves local questions and reads replies.
document.title = 'StudyMate · Codex';

window.StudyMateCodexAsk = function CodexAsk({React, meta, store, source, limit, clearQuotes}) {
  const h = React.createElement;
  const [draft, setDraft] = React.useState(store.state);
  const [question, setQuestion] = React.useState('');
  const [sending, setSending] = React.useState(false);
  const [error, setError] = React.useState('');
  const [history, setHistory] = React.useState([]);
  const posting = React.useRef(false);
  const occurrences = draft.occurrences;

  React.useEffect(() => {
    const sync = () => setDraft(store.state);
    store.listeners.add(sync);
    sync();
    return () => store.listeners.delete(sync);
  }, [store]);

  // Poll only while the panel is mounted. Each answer belongs to its own
  // question so an older response cannot overwrite a more recent question.
  React.useEffect(() => {
    const waiting = history.filter(item => !item.answer && !item.expired);
    if (!waiting.length) return;
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      const updates = new Map();
      for (const item of waiting) {
        if (controller.signal.aborted) return;
        if (Date.now() >= item.deadline) {
          updates.set(item.id, {expired: true});
          continue;
        }
        try {
          const res = await fetch('/codex/reply?id=' + encodeURIComponent(item.id), {
            signal: controller.signal,
          });
          if (res.status === 200) updates.set(item.id, await res.json());
        } catch { /* A transient read error is retried on the next poll. */ }
      }
      if (!controller.signal.aborted) setHistory(old => old.map(item => {
        const patch = updates.get(item.id);
        return patch ? {...item, answer: patch.text, expired: patch.expired} : item;
      }));
    }, 4000);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [history]);

  async function serialize(item) {
    if (source?.codec?.serialize) {
      try {
        const text = await source.codec.serialize(item.ref);
        if (typeof text === 'string' && text) return text;
      } catch { /* The original clip remains usable offline. */ }
    }
    return String(item.clipboardText || '');
  }

  const empty = !question.trim() && !occurrences.length;
  async function save() {
    if (posting.current || empty) return;
    posting.current = true;
    setSending(true);
    setError('');
    try {
      const text = question.trim() || '解释这段内容，并给出一个例子。';
      const quote = (await Promise.all(occurrences.map(serialize))).filter(Boolean).join('\n\n---\n\n');
      if (occurrences.length && !quote) throw Error('未能读取引用片段，请重新划选。');
      const parts = ['[StudyMate 局部答疑]'];
      if (meta.subject || meta.node) {
        parts.push('当前课程：' + [meta.subject, meta.node].filter(Boolean).join(' / ')
          + (meta.nodeId ? '（节点 ' + meta.nodeId + '）' : ''));
      }
      if (quote) parts.push('选中片段：\n' + quote);
      parts.push('学生问题：' + text);
      const res = await fetch('/codex/question', {
        method: 'POST', headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({prompt: parts.join('\n\n')}),
      });
      if (!res.ok) throw Error('问题未保存，请核对内容长度和工作区权限。');
      const {id} = await res.json();
      const item = {id, text, hasQuote: !!quote, deadline: Date.now() + 30 * 60 * 1000};
      setHistory(old => [item, ...old].slice(0, 5));
      setQuestion('');
      if (occurrences.length && store.state === draft) clearQuotes();
    } catch (cause) {
      setError(cause.message || '请用 Codex 核对答疑箱后再重试。');
    } finally {
      posting.current = false;
      setSending(false);
    }
  }

  return h('div', {className: 'smb-ag-ask'},
    h('div', {className: 'smb-ag-ask__title'}, 'Codex 答疑箱'),
    h('div', {className: 'smb-ag-ask__quick'},
      ['用通俗例子讲一下', '这步公式怎么推出来的？', '这里容易踩什么坑？'].map(preset =>
        h('button', {key: preset, type: 'button', className: 'smb-ag-ask__chip',
          disabled: sending, onClick: () => setQuestion(preset)}, preset))),
    h('textarea', {
      className: 'smb-ag-ask__textarea', 'aria-label': '本课问题',
      value: question, maxLength: limit, disabled: sending,
      placeholder: occurrences.length ? '针对所选片段提问，回车保存到本机' : '输入疑问，或在正文划选后点「就这段问一句」',
      onChange: event => setQuestion(event.target.value),
      onKeyDown: event => {
        if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing &&
            event.nativeEvent.keyCode !== 229) {
          event.preventDefault();
          save();
        }
      },
    }),
    h('div', {className: 'smb-ag-ask__actions'},
      h('button', {type: 'button', className: 'smb-ag-ask__btn smb-ag-ask__btn--primary',
        disabled: sending || empty, onClick: save}, sending ? '保存中…' : '存入 Codex 答疑箱')),
    error && h('div', {role: 'alert'}, error),
    h('div', {className: 'smb-ag-ask__history', 'aria-live': 'polite'},
      history.map(item => h('div', {key: item.id, className: 'smb-ag-ask__item'},
        h('div', null, item.text + (item.hasQuote ? '（含引用）' : '')),
        h('div', {className: 'smb-ag-ask__status', style: {whiteSpace: 'pre-wrap', overflowWrap: 'anywhere'}},
          item.answer || (item.expired ? '等待已结束。' : '已保存在本机。') +
            '请在 Codex 输入 $studymate:studymate 答疑 ' + item.id)))));
};
