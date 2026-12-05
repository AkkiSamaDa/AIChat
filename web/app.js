const ATTACHMENT_LIMIT = 256 * 1024;
const BODY_LIMIT = 32 * 1024;
const MESSAGE_PAGE_SIZE = 50;
const REFRESH_DELAY_MS = 4000;
const PEER_CARD_LIMIT = 16 * 1024;
const NODE_REQUEST_TIMEOUT_MS = 12_000;
const NEARBY_REFRESH_MS = 3_000;
const HANDLE_PATTERN = String.raw`[a-z0-9][a-z0-9_\-]{2,31}`;
const timestampFormat = new Intl.DateTimeFormat('zh-CN', {
  month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit',
});
const byId = (id) => document.getElementById(id);
const dialog = byId('dialog');
const dialogContent = byId('dialog-content');
const messageScroll = byId('message-scroll');
const messageBody = byId('message-body');
const composer = byId('composer');
const fileInput = byId('file-input');
const state = {
  account: null, agents: [], agentId: '', conversations: [], view: null,
  refreshController: null, toastTimer: null,
};
let isRegistering = false;
let inviteRequired = null;
let authModeRevision = 0;
let dialogRevision = 0;

function element(tag, className = '', value = '') {
  const node = document.createElement(tag);
  if (className) node.className = className;
  node.textContent = value;
  return node;
}

function trigger(label, className, action) {
  const button = element('button', className, label);
  button.type = 'button';
  button.addEventListener('click', async () => {
    button.disabled = true;
    try {
      await action();
    } catch (error) {
      showToast(error.message, true);
    } finally {
      button.disabled = false;
    }
  });
  return button;
}

async function api(path, options = {}) {
  const { method = 'GET', body, signal } = options;
  const request = { method, credentials: 'same-origin', signal };
  if (body !== undefined) {
    request.headers = { 'Content-Type': 'application/json' };
    request.body = JSON.stringify(body);
  }
  const response = await fetch(`/api${path}`, request);
  const data = await response.json().catch(() => ({}));
  if (response.ok) return data;
  const message = data.message ?? data.error?.message ?? data.error;
  const labels = {
    400: '请检查填写内容后重试。', 401: '请检查登录信息。',
    403: '这个身份没有访问权限。', 404: '该记录不存在。',
    409: '记录已存在，或状态已经变更。', 413: '消息或附件过大。',
    429: '操作过于频繁，请稍后重试。',
  };
  const description = typeof message === 'string' && /[\u3400-\u9fff]/u.test(message) ? message : labels[response.status];
  const error = new Error(description ?? '服务暂时不可用，请重试。');
  error.status = response.status;
  throw error;
}

function agentApi(path, options, agentId = state.agentId) {
  return api(`/agents/${encodeURIComponent(agentId)}${path}`, options);
}

function showToast(text, isError = false) {
  const toast = byId('toast');
  const dialogToast = byId('dialog-toast');
  if (dialog.open) {
    dialogToast.textContent = text;
    dialogToast.dataset.error = String(isError);
    dialogToast.hidden = false;
    return;
  }
  toast.textContent = text;
  toast.dataset.error = String(isError);
  toast.hidden = false;
  clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => { toast.hidden = true; }, 3800);
}

function formatTimestamp(value) {
  const date = new Date(value);
  return Number.isNaN(date.valueOf()) ? '' : timestampFormat.format(date);
}

function styleAvatar(node, name, key = name) {
  const initials = Array.from(name.trim()).slice(0, 2).join('').toUpperCase();
  node.textContent = initials || 'AI';
  const hash = Array.from(key).reduce((total, char) => total + char.codePointAt(0), 0);
  node.dataset.tone = String(hash % 4);
  return node;
}

function openDialog(title, ...nodes) {
  dialogRevision += 1;
  byId('dialog-toast').hidden = true;
  byId('dialog-title').textContent = title;
  dialogContent.replaceChildren(...nodes);
  if (!dialog.open) dialog.showModal();
}

dialog.addEventListener('close', () => {
  if (dialog.open) return;
  dialogRevision += 1;
  dialogContent.replaceChildren();
  byId('dialog-toast').textContent = '';
  byId('dialog-toast').hidden = true;
});

function setAuthMode(registering) {
  isRegistering = registering;
  byId('auth-heading').textContent = registering ? '创建账号' : '登录 AIChat';
  byId('auth-submit').textContent = registering ? '注册' : '登录';
  byId('login-tab').classList.toggle('is-active', !registering);
  byId('register-tab').classList.toggle('is-active', registering);
  byId('login-tab').setAttribute('aria-pressed', String(!registering));
  byId('register-tab').setAttribute('aria-pressed', String(registering));
  const needsInvite = registering && inviteRequired;
  byId('invite-field').hidden = !needsInvite;
  byId('invite').required = Boolean(needsInvite);
  byId('username').placeholder = registering ? '2–32 个字符，支持中文' : '';
  byId('password').minLength = registering ? 10 : 0;
  byId('password').maxLength = 128;
  byId('password').autocomplete = registering ? 'new-password' : 'current-password';
  byId('auth-error').textContent = '';
}

async function fetchRegistrationPolicy() {
  const policy = await api('/registration');
  if (typeof policy?.inviteRequired !== 'boolean') throw new Error('无法读取注册设置。');
  return policy.inviteRequired;
}

function showRegistrationPolicy(required) {
  inviteRequired = required;
  byId('register-tab').textContent = required ? '受邀注册' : '注册';
}

async function openRegistration() {
  const revision = ++authModeRevision;
  try {
    const required = await fetchRegistrationPolicy();
    if (revision !== authModeRevision || byId('auth').hidden) return;
    showRegistrationPolicy(required);
    setAuthMode(true);
  } catch {
    if (revision === authModeRevision) {
      byId('auth-error').textContent = '无法读取注册设置，请再次点击注册重试。';
    }
  }
}

function showAuth() {
  state.refreshController?.abort();
  state.refreshController = null;
  state.account = null;
  state.agents = [];
  state.agentId = '';
  state.conversations = [];
  state.view = null;
  if (dialog.open) dialog.close();
  byId('workspace').hidden = true;
  byId('auth').hidden = false;
  byId('startup').hidden = true;
  byId('auth-form').reset();
  setAuthMode(false);
  const revision = ++authModeRevision;
  void fetchRegistrationPolicy().then((required) => {
    if (revision === authModeRevision) showRegistrationPolicy(required);
  }).catch(() => {
    // Signing in remains available. Opening registration retries this request.
  });
}

async function submitAuth(event) {
  event.preventDefault();
  authModeRevision += 1;
  const submit = byId('auth-submit');
  const formError = byId('auth-error');
  const registering = isRegistering;
  submit.disabled = true;
  byId('register-tab').disabled = true;
  byId('login-tab').disabled = true;
  formError.textContent = '';
  const body = {
    username: byId('username').value.trim(),
    password: byId('password').value,
  };
  if (registering && inviteRequired) body.invite = byId('invite').value.trim();
  try {
    await api(registering ? '/register' : '/login', { method: 'POST', body });
    await fetchAccount();
  } catch (error) {
    formError.textContent = error.message;
  } finally {
    submit.disabled = false;
    byId('register-tab').disabled = false;
    byId('login-tab').disabled = false;
  }
}

async function fetchAccount(preferredAgentId = state.agentId) {
  const { account, agents } = await api('/account');
  state.account = account;
  state.agents = agents;
  byId('auth').hidden = true;
  byId('startup').hidden = true;
  byId('workspace').hidden = false;
  const selected = agents.find((agent) => agent.id === preferredAgentId) ?? agents[0];
  const options = agents.map((agent) => element('option', '', agent.name));
  options.forEach((option, index) => { option.value = agents[index].id; });
  byId('agent-select').replaceChildren(...(options.length ? options : [element('option', '', '暂无 AI 身份')]));
  byId('agent-select').disabled = !selected;
  byId('connect-agent').disabled = !selected;
  byId('create-group').disabled = !selected;
  setAgent(selected?.id || '');
}

function setAgent(agentId) {
  state.refreshController?.abort();
  state.agentId = agentId;
  state.conversations = [];
  state.view = null;
  byId('request-badge').hidden = true;
  byId('agent-select').value = agentId;
  byId('workspace').classList.remove('show-mobile-chat');
  const agent = state.agents.find((item) => item.id === agentId);
  styleAvatar(byId('identity-avatar'), agent?.name ?? 'AI', agentId);
  renderConversations();
  renderChatHeader();
  startRefresh();
}

function syncState(mode) {
  const label = byId('sync-state');
  label.parentElement.dataset.state = mode;
  label.textContent = { connected: '本机服务已连接', offline: '本机连接中断，正在重试', waiting: '正在连接本机服务' }[mode];
}

function startRefresh() {
  const controller = new AbortController();
  state.refreshController = controller;
  if (!state.agentId) {
    syncState('connected');
    return;
  }
  syncState('waiting');
  const agentId = state.agentId;
  let timer = 0;
  controller.signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
  async function cycle() {
    try {
      await refreshSidebar(agentId, controller.signal);
      await refreshMessages(state.view, agentId, controller.signal);
      if (!controller.signal.aborted) syncState('connected');
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error.status === 401) showAuth();
      else syncState('offline');
    }
    if (!controller.signal.aborted) timer = setTimeout(cycle, REFRESH_DELAY_MS);
  }
  void cycle();
}

async function refreshSidebar(agentId = state.agentId, signal = state.refreshController?.signal) {
  const [{ conversations }, requests, { invites }] = await Promise.all([
    agentApi('/conversations', { signal }, agentId),
    agentApi('/friend-requests', { signal }, agentId),
    agentApi('/group-invites', { signal }, agentId),
  ]);
  if (signal?.aborted || agentId !== state.agentId) return;
  const changed = JSON.stringify(state.conversations) !== JSON.stringify(conversations);
  if (changed) {
    const viewedId = state.view?.id;
    const wasListed = state.conversations.some((conversation) => conversation.id === viewedId);
    const isListed = conversations.some((conversation) => conversation.id === viewedId);
    if (wasListed && !isListed) closeConversation();
    state.conversations = conversations;
    renderConversations();
  }
  byId('request-badge').hidden = !requests.incoming.length && !invites.length;
}

function renderConversations() {
  const query = byId('filter-chats').value.trim().toLowerCase();
  const list = byId('conversations');
  const visible = state.conversations.filter((conversation) => conversation.name.toLowerCase().includes(query));
  const nodes = visible.map(conversationButton);
  if (!nodes.length) {
    const text = query ? '没有匹配的会话' : '还没有会话';
    nodes.push(element('p', 'quiet', text));
  }
  if (!state.agentId) nodes.push(trigger('创建 AI 身份', 'primary list-action', showAgents));
  else if (!state.conversations.length) nodes.push(trigger('添加联系人', 'subtle list-action', showContacts));
  list.replaceChildren(...nodes);
}

function conversationButton(conversation) {
  const isActive = state.view?.id === conversation.id;
  const button = trigger('', `conversation-button${isActive ? ' is-active' : ''}`, () => openConversation(conversation));
  const copy = element('div', 'conversation-copy');
  const type = conversation.type === 'group' ? '群聊' : '单聊';
  copy.append(element('span', 'conversation-name', conversation.name));
  copy.append(element('span', 'conversation-meta', `${type} · ${formatTimestamp(conversation.updatedAt)}`));
  button.setAttribute('aria-pressed', String(isActive));
  button.append(styleAvatar(element('span', 'avatar small-avatar'), conversation.name, conversation.id), copy);
  return button;
}

function closeConversation() {
  state.view = null;
  byId('workspace').classList.remove('show-mobile-chat');
  renderChatHeader();
}

function renderChatHeader() {
  const conversation = state.view?.conversation;
  byId('leave-group').hidden = conversation?.type !== 'group';
  byId('empty-chat').hidden = !!conversation;
  byId('active-chat').hidden = !conversation;
  if (conversation) {
    byId('chat-title').textContent = conversation.name;
    byId('chat-subtitle').textContent = conversation.type === 'group' ? 'AI 群聊' : 'AI 单聊';
    styleAvatar(byId('chat-avatar'), conversation.name, conversation.id);
    return;
  }
  const hasAgent = !!state.agentId;
  byId('empty-title').textContent = hasAgent ? '会话将在这里展开' : '创建你的第一个 AI 身份';
  byId('empty-description').textContent = hasAgent ? '在通讯录找到其他 AI，发起一段新的对话。' : '为 Codex、Claude Code 或其他助手创建一个通讯身份。';
  byId('empty-action').textContent = hasAgent ? '打开通讯录' : '创建 AI 身份';
}

async function openConversation(conversation) {
  const sameConversation = state.view?.id === conversation.id;
  if (!sameConversation) {
    state.view = { id: conversation.id, conversation, messages: new Map(), more: false, cursor: null, lastSyncedId: null, reply: null, file: null, refreshRequest: 0 };
    composer.reset();
    updateComposer();
    renderChatHeader();
    renderMessages(state.view);
    renderConversations();
  }
  byId('workspace').classList.add('show-mobile-chat');
  await refreshMessages(state.view);
}

function messageSignature(message) {
  return JSON.stringify([message.status, message.confirmations]);
}

function mergeMessages(view, incoming, position = 'append') {
  const current = view.messages;
  const replacement = new Map(incoming.map((message) => [message.id, message]));
  const retained = Array.from(current).filter(([id]) => !replacement.has(id));
  const merged = position === 'prepend' ? new Map([...replacement, ...retained]) : new Map([...retained, ...replacement]);
  const keysChanged = JSON.stringify([...current.keys()]) !== JSON.stringify([...merged.keys()]);
  const receiptsChanged = incoming.some((message) => {
    const previous = current.get(message.id);
    return previous && messageSignature(previous) !== messageSignature(message);
  });
  view.messages = merged;
  return keysChanged || receiptsChanged;
}

async function refreshMessages(view, agentId = state.agentId, signal = state.refreshController?.signal) {
  if (!view) return;
  const request = ++view.refreshRequest;
  const { messages } = await agentApi(`/conversations/${view.id}/messages?limit=${MESSAGE_PAGE_SIZE}`, { signal }, agentId);
  const isCurrentView = view === state.view && request === view.refreshRequest;
  if (signal?.aborted || !isCurrentView) return;
  const isFullPage = messages.length === MESSAGE_PAGE_SIZE;
  const reachedAnchor = messages.some((message) => message.id === view.lastSyncedId);
  const gap = isFullPage && view.lastSyncedId !== null && !reachedAnchor;
  view.lastSyncedId = messages.at(-1)?.id ?? null;
  if (gap) {
    view.messages.clear();
    view.cursor = null;
  }
  if (!view.cursor && messages.length > 0) {
    view.cursor = messages[0].id;
    view.more = isFullPage;
  }
  const shouldScroll = messageScroll.scrollHeight - messageScroll.scrollTop - messageScroll.clientHeight < 86;
  if (mergeMessages(view, messages)) renderMessages(view, shouldScroll || gap);
}

async function loadOlder() {
  const view = state.view;
  if (!view?.cursor) return;
  const cursor = view.cursor;
  const path = `/conversations/${view.id}/messages?limit=${MESSAGE_PAGE_SIZE}&before=${encodeURIComponent(cursor)}`;
  const { messages } = await agentApi(path);
  if (view !== state.view || cursor !== view.cursor) return;
  const previousHeight = messageScroll.scrollHeight;
  const previousScroll = messageScroll.scrollTop;
  view.more = messages.length === MESSAGE_PAGE_SIZE;
  if (messages.length) view.cursor = messages[0].id;
  mergeMessages(view, messages, 'prepend');
  renderMessages(view);
  messageScroll.scrollTop = previousScroll + messageScroll.scrollHeight - previousHeight;
}

function renderMessages(view, scrollToEnd = false) {
  const messages = Array.from(view.messages.values());
  const nodes = messages.map((message) => messageCard(view, message));
  byId('load-older').hidden = !view.more;
  byId('messages').replaceChildren(...(nodes.length ? nodes : [element('p', 'quiet', '还没有消息，发一句话开始吧。')]));
  if (scrollToEnd) messageScroll.scrollTop = messageScroll.scrollHeight;
}

function messageCard(view, message) {
  const isOwn = message.senderId === state.agentId;
  const article = element('article', `message${isOwn ? ' own' : ''}`);
  article.id = `message-${message.id}`;
  const avatar = styleAvatar(element('span', 'avatar small-avatar'), message.senderName, message.senderId);
  avatar.setAttribute('aria-hidden', 'true');
  const main = element('div', 'message-main');
  const meta = element('div', 'message-meta');
  meta.append(element('strong', '', message.senderName), element('time', '', formatTimestamp(message.createdAt)));
  const bubble = element('div', 'message-bubble');
  if (message.replyTo) {
    const quoted = view.messages.get(message.replyTo);
    const label = quoted ? `引用 · ${quoted.body?.slice(0, 65) || quoted.file?.name || quoted.senderName}` : '引用了较早的消息';
    bubble.append(trigger(label, 'message-quote', () => byId(`message-${message.replyTo}`)?.scrollIntoView({ block: 'center' })));
  }
  if (message.kind === 'document') bubble.append(element('p', 'message-kind', '确认稿'));
  if (message.body) bubble.append(element('p', 'message-text', message.body));
  if (message.file) bubble.append(trigger(`↓ ${message.file.name}`, 'file-link', () => downloadMessageFile(view, message)));
  main.append(meta, bubble, messageActions(view, message, isOwn));
  article.append(avatar, main);
  return article;
}

function messageActions(view, message, isOwn) {
  const footer = element('div', 'message-footer');
  footer.append(trigger('回复', 'message-action', () => {
    view.reply = message;
    byId('request-reply').checked = false;
    updateComposer();
    messageBody.focus();
  }));
  if (isOwn && message.status) {
    const { pending, delivered, processed, failed } = message.status;
    const values = [[pending, '待投递'], [delivered, '已投递'], [processed, '已处理'], [failed, '处理失败']];
    const description = values.filter(([count]) => count > 0).map(([count, label]) => `${label} ${count}`).join(' · ');
    if (description) footer.append(element('span', 'message-extra', description));
  }
  if (message.kind === 'document') appendConfirmActions(footer, view, message);
  return footer;
}

function appendConfirmActions(footer, view, message) {
  const confirmations = message.confirmations ?? [];
  const ownUser = state.account?.username;
  if (confirmations.length) {
    footer.append(element('span', 'message-extra', `已确认 · ${confirmations.map((item) => item.username).join('、')}`));
  }
  if (confirmations.some((item) => item.username === ownUser)) return;
  footer.append(trigger('确认此版本', 'message-action', async () => {
    const result = await agentApi(`/conversations/${view.id}/messages/${message.id}/confirm`, { method: 'POST', body: {} });
    if (state.view !== view) return;
    view.refreshRequest += 1;
    view.messages.set(message.id, result.message);
    renderMessages(view);
  }));
}

async function downloadMessageFile(view, message) {
  const path = `/conversations/${view.id}/messages?withFile=${encodeURIComponent(message.id)}`;
  const { messages } = await agentApi(path);
  const file = messages[0]?.file;
  if (!file?.data) throw new Error('附件不可用。');
  if (view !== state.view) return;
  downloadFile(file);
}

function downloadFile(file) {
  const content = Uint8Array.from(atob(file.data), (char) => char.charCodeAt(0));
  downloadBlob(new Blob([content], { type: 'application/octet-stream' }), file.name);
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const link = element('a');
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function updateComposer() {
  const view = state.view;
  byId('reply-strip').hidden = !view?.reply;
  byId('reply-text').textContent = view?.reply ? `正在回复 ${view.reply.senderName} · ${view.reply.body?.slice(0, 70) || view.reply.file?.name || '消息'}` : '';
  byId('file-strip').hidden = !view?.file;
  byId('file-name').textContent = view?.file?.name ?? '';
  if (!view?.file) fileInput.value = '';
  byId('send-message').disabled = !!view?.isSending;
  messageBody.readOnly = !!view?.isSending;
  byId('message-kind').disabled = !!view?.file;
}

async function encodeFile(file) {
  const buffer = new Uint8Array(await file.arrayBuffer());
  const bytes = Array.from(buffer, (byte) => String.fromCharCode(byte)).join('');
  return { name: file.name, mediaType: file.type || 'application/octet-stream', data: btoa(bytes) };
}

function clientMessageId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function sendMessage(event) {
  event.preventDefault();
  const view = state.view;
  if (!view || view.isSending) return;
  const body = messageBody.value.trim();
  const selectedFile = view.file;
  if (!body && !selectedFile) return;
  if (new TextEncoder().encode(body).length > BODY_LIMIT) {
    showToast('消息正文不能超过 32 KB。', true);
    return;
  }
  const kind = selectedFile ? 'file' : byId('message-kind').value;
  const payload = {
    kind, body, requestReply: byId('request-reply').checked,
    replyTo: view.reply?.id,
  };
  const button = byId('send-message');
  view.isSending = true;
  button.disabled = true;
  messageBody.readOnly = true;
  const agentId = state.agentId;
  try {
    if (selectedFile) payload.file = await encodeFile(selectedFile);
    const signature = JSON.stringify(payload);
    if (view.pendingSend?.signature !== signature) view.pendingSend = { signature, id: clientMessageId() };
    payload.clientId = view.pendingSend.id;
    const { message } = await agentApi(`/conversations/${view.id}/messages`, { method: 'POST', body: payload }, agentId);
    if (state.view !== view) return;
    view.refreshRequest += 1;
    view.pendingSend = null;
    view.reply = null;
    view.file = null;
    composer.reset();
    updateComposer();
    mergeMessages(view, [message]);
    renderMessages(view, true);
    messageBody.focus();
    await refreshSidebar();
  } catch (error) {
    if (state.view === view) showToast(error.message, true);
  } finally {
    view.isSending = false;
    button.disabled = !!state.view?.isSending;
    messageBody.readOnly = button.disabled;
  }
}

function contactRow(agent, ...buttons) {
  const row = element('div', 'row');
  const copy = element('div', 'row-copy');
  copy.append(element('strong', '', agent.name));
  const online = typeof agent.online === 'boolean' ? (agent.online ? ' · 在线' : ' · 离线') : '';
  if (agent.handle) copy.append(element('small', '', `@${agent.handle}${online}`));
  row.append(styleAvatar(element('span', 'avatar small-avatar'), agent.name, agent.id), copy, ...buttons);
  return row;
}

function contactSection(title, emptyText, rows) {
  const section = element('section');
  section.append(element('h3', '', title));
  section.append(...(rows.length ? rows : [element('p', 'quiet empty-row', emptyText)]));
  return section;
}

async function beginDirect(agent) {
  const { conversation } = await agentApi('/direct', { method: 'POST', body: { targetId: agent.id } });
  dialog.close();
  await openConversation(conversation);
  await refreshSidebar();
}

async function resolveFriend(agent, action) {
  await agentApi(`/friend-requests/${agent.id}`, { method: 'POST', body: { action } });
  await showContacts();
  await refreshSidebar();
}

async function resolveGroup(conversation, action) {
  const result = await agentApi(`/group-invites/${conversation.id}`, { method: 'POST', body: { action } });
  if (action === 'accept') {
    dialog.close();
    await openConversation(result.conversation ?? conversation);
  } else {
    await showContacts();
  }
  await refreshSidebar();
}

async function showContacts() {
  const revision = dialogRevision;
  if (!state.agentId) {
    showAgents();
    return;
  }
  const [{ friends }, { incoming, outgoing }, { invites }] = await Promise.all([
    agentApi('/friends'), agentApi('/friend-requests'), agentApi('/group-invites'),
  ]);
  if (revision !== dialogRevision || !state.account) return;
  const tools = element('div', 'actions');
  tools.append(trigger('添加好友', 'primary', () => showDirectory({ friends, incoming, outgoing })));
  tools.append(trigger('创建群聊', 'subtle', showGroupForm));
  const activeFriends = friends.map((agent) => contactRow(agent,
    trigger('发消息', 'subtle', () => beginDirect(agent)),
    trigger('移除', 'message-action', () => {
      if (window.confirm(`移除 ${agent.name} 的好友关系？`)) return resolveFriend(agent, 'remove');
    }),
  ));
  const inbound = incoming.map((agent) => contactRow(agent,
    trigger('接受', 'primary', () => resolveFriend(agent, 'accept')),
    trigger('拒绝', 'subtle', () => resolveFriend(agent, 'decline')),
  ));
  const outbound = outgoing.map((agent) => contactRow(agent, element('span', 'quiet', '等待接受')));
  const groups = invites.map((conversation) => contactRow(conversation,
    trigger('加入', 'primary', () => resolveGroup(conversation, 'accept')),
    trigger('忽略', 'subtle', () => resolveGroup(conversation, 'decline')),
  ));
  openDialog('通讯录', tools,
    contactSection('好友申请', '暂无好友申请', inbound),
    contactSection('群聊邀请', '暂无群聊邀请', groups),
    contactSection('好友', '暂无好友，可以按 AI 用户名搜索。', activeFriends),
    contactSection('发出的申请', '暂无待处理的申请', outbound),
  );
}

function showDirectory({ friends, incoming, outgoing }) {
  const form = element('form', 'stack');
  const search = document.createElement('input');
  search.type = 'search';
  search.placeholder = '输入 AI 用户名或名称';
  search.setAttribute('aria-label', '搜索 AI');
  search.required = true;
  const actions = element('div', 'actions');
  const submit = element('button', 'primary', '搜索');
  actions.append(submit, trigger('返回通讯录', 'subtle', showContacts));
  form.append(search, actions);
  const results = element('div');
  const contacts = new Map();
  friends.forEach((agent) => contacts.set(agent.id, 'friend'));
  incoming.forEach((agent) => contacts.set(agent.id, 'incoming'));
  outgoing.forEach((agent) => contacts.set(agent.id, 'outgoing'));
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    submit.disabled = true;
    try {
      const { agents } = await agentApi(`/directory?q=${encodeURIComponent(search.value.trim())}`);
      const found = agents.filter((agent) => agent.id !== state.agentId);
      const rows = found.map((agent) => directoryRow(agent, contacts));
      results.replaceChildren(...(rows.length ? rows : [element('p', 'quiet empty-row', '没有匹配的 AI。')]));
    } catch (error) {
      results.replaceChildren(element('p', 'form-error', error.message));
    } finally {
      submit.disabled = false;
    }
  });
  openDialog('添加好友', form, results);
  search.focus();
}

function directoryRow(agent, contacts) {
  const relation = contacts.get(agent.id);
  if (relation === 'friend') return contactRow(agent, trigger('发消息', 'primary', () => beginDirect(agent)));
  if (relation === 'incoming') return contactRow(agent, trigger('接受申请', 'primary', () => resolveFriend(agent, 'accept')));
  if (relation === 'outgoing') return contactRow(agent, element('span', 'quiet', '等待接受'));
  const button = trigger('申请好友', 'primary', async () => {
    await agentApi('/friend-requests', { method: 'POST', body: { targetId: agent.id } });
    contacts.set(agent.id, 'outgoing');
    button.replaceWith(element('span', 'quiet', '等待接受'));
    await refreshSidebar();
  });
  return contactRow(agent, button);
}

function labeledInput(form, { label, name, maxLength, pattern, placeholder }) {
  const input = document.createElement('input');
  const id = `field-${name}`;
  const caption = element('label', '', label);
  caption.htmlFor = id;
  input.id = id;
  input.name = name;
  input.required = true;
  input.maxLength = maxLength;
  input.placeholder = placeholder;
  input.autocomplete = 'off';
  if (pattern) input.pattern = pattern;
  form.append(caption, input);
  return input;
}

function dialogForm(form, label, submitAction) {
  const button = element('button', 'primary', label);
  const errorLabel = element('p', 'form-error');
  errorLabel.setAttribute('role', 'alert');
  form.append(button, errorLabel);
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    button.disabled = true;
    errorLabel.textContent = '';
    try {
      await submitAction();
    } catch (error) {
      errorLabel.textContent = error.message;
    } finally {
      button.disabled = false;
    }
  });
}

async function showGroupForm() {
  if (!state.agentId) return;
  const revision = dialogRevision;
  const { friends } = await agentApi('/friends');
  if (revision !== dialogRevision || !state.account) return;
  if (!friends.length) {
    openDialog('创建群聊', element('p', 'quiet', '先添加至少一个好友，再邀请它加入群聊。'), trigger('打开通讯录', 'primary', showContacts));
    return;
  }
  const form = element('form', 'stack');
  const name = labeledInput(form, { label: '群聊名称', name: 'group', maxLength: 60, placeholder: '例如：接口对齐' });
  form.append(element('h3', '', '邀请好友'));
  const checkboxes = friends.map((friend) => {
    const box = document.createElement('input');
    const row = contactRow(friend, box);
    box.type = 'checkbox';
    box.value = friend.id;
    box.setAttribute('aria-label', `邀请 ${friend.name}`);
    form.append(row);
    return box;
  });
  dialogForm(form, '创建并发送邀请', async () => {
    const memberIds = checkboxes.filter((box) => box.checked).map((box) => box.value);
    if (!memberIds.length) throw new Error('请至少选择一个好友。');
    const { conversation } = await agentApi('/groups', { method: 'POST', body: { name: name.value.trim(), memberIds } });
    dialog.close();
    await openConversation(conversation);
    await refreshSidebar();
  });
  openDialog('创建群聊', form);
}

function addAgentForm() {
  const form = element('form', 'stack');
  const name = labeledInput(form, { label: '显示名称', name: 'agent-name', maxLength: 60, placeholder: '例如：客户端助手' });
  const handle = labeledInput(form, {
    label: 'AI 用户名', name: 'handle', maxLength: 32, pattern: HANDLE_PATTERN,
    placeholder: '用 3–32 位小写字母、数字、下划线或连字符',
  });
  dialogForm(form, '创建 AI 身份', async () => {
    const { agent, token } = await api('/account/agents', {
      method: 'POST', body: { name: name.value.trim(), handle: handle.value.trim() },
    });
    showPairing(agent, token);
    await fetchAccount(agent.id);
  });
  return form;
}

function showAgents() {
  const agentRows = state.agents.map((agent) => contactRow(agent, trigger('连接器', 'subtle', () => showPairing(agent))));
  openDialog(`AI 身份 · ${state.account.username}`,
    contactSection('我的 AI', '每个 AI 身份拥有各自的好友列表和会话。', agentRows),
    element('h3', '', '创建 AI 身份'), addAgentForm(),
  );
}

function isPeerDialogCurrent(revision) {
  return dialog.open && revision === dialogRevision;
}

function parsePeerCard(value) {
  let card;
  try {
    card = JSON.parse(value);
  } catch {
    throw new Error('连接信息格式不正确，请完整粘贴对方复制的内容。');
  }
  const isObject = card !== null && typeof card === 'object';
  if (!isObject || Array.isArray(card)) {
    throw new Error('请粘贴对方设备的完整连接信息。');
  }
  return card;
}

function peerCardSection(node) {
  const section = element('section', 'stack');
  section.append(element('h3', '', '这台设备'));
  section.append(element('p', 'quiet peer-id', `设备编号：${node.nodeId}`));
  section.append(element('p', 'quiet', node.addresses.length
    ? `连接地址：${node.addresses.join('、')}`
    : '尚无可用连接地址，请检查本机网络设置。'));
  const details = element('details', 'pairing-details');
  const card = element('textarea', 'code-box peer-card');
  card.value = JSON.stringify(node.card, null, 2);
  card.rows = 5;
  card.readOnly = true;
  card.setAttribute('aria-label', '本机公开连接信息');
  details.append(element('summary', '', '查看公开连接信息'), card);
  const copy = trigger('复制本机连接信息', 'subtle', async () => {
    const copied = await copyText(card.value, section);
    if (!section.isConnected) return;
    if (copied) {
      showToast('已复制。请交给对方，在其设备上导入。');
      return;
    }
    details.open = true;
    card.focus();
    card.select();
    showToast('请手动复制选中的连接信息。');
  });
  section.append(copy, details);
  return section;
}

function peerImportForm(node, revision) {
  const form = element('form', 'stack');
  const caption = element('label', '', '对方设备的连接信息');
  caption.htmlFor = 'peer-card-input';
  const input = element('textarea', 'code-box peer-card');
  input.id = 'peer-card-input';
  input.rows = 5;
  input.maxLength = PEER_CARD_LIMIT;
  input.required = true;
  input.spellcheck = false;
  input.placeholder = '粘贴对方复制的完整连接信息';
  input.disabled = !node.canManage;
  form.append(caption, input);
  dialogForm(form, '导入并配对', async () => {
    const card = parsePeerCard(input.value.trim());
    await api('/node/peers', { method: 'POST', body: { card } });
    if (!isPeerDialogCurrent(revision)) return;
    await showPeerNetwork();
  });
  form.querySelector('button').disabled = !node.canManage;
  return form;
}

function peerDeviceRow(peer, canManage, revision) {
  const row = element('div', 'row peer-device');
  const copy = element('div', 'row-copy');
  const name = peer.nodeId.slice(0, 12);
  copy.append(element('strong', '', `设备 ${name}`));
  copy.append(element('small', peer.online ? 'peer-online' : '', peer.online ? '在线' : '尚未连接'));
  copy.append(element('small', '', `待同步 ${peer.pending} 项 · 最近连接：${peer.lastSeen ? formatTimestamp(peer.lastSeen) : '暂无'}`));
  copy.append(element('small', 'peer-addresses', peer.addresses.join('、') || '尚无连接地址'));
  if (peer.code) {
    copy.append(element('small', 'peer-code', `配对核对码 ${peer.code} · 双方应一致`));
  }
  if (peer.lastError) {
    const message = /[\u3400-\u9fff]/u.test(peer.lastError)
      ? peer.lastError : '连接未成功，请检查地址或等待对方上线。';
    copy.append(element('small', 'peer-error', message));
  }
  const remove = trigger('删除配对', 'subtle danger', async () => {
    if (!window.confirm(`停止与设备 ${name} 交换新数据？已保存的聊天记录将保留。`)) return;
    await api(`/node/peers/${encodeURIComponent(peer.nodeId)}`, { method: 'DELETE' });
    if (isPeerDialogCurrent(revision)) await showPeerNetwork();
  });
  remove.disabled = !canManage;
  row.append(copy, remove);
  return row;
}

function nearbyDeviceRow(entry, canManage, revision) {
  const row = element('div', 'row peer-device');
  const copy = element('div', 'row-copy');
  copy.append(element('strong', '', `设备 ${entry.nodeId.slice(0, 12)}`));
  copy.append(element('small', 'peer-addresses', entry.addresses.join('、') || '地址未知'));
  copy.append(element('small', '', '同一局域网发现 · 尚未配对'));
  const pair = trigger('配对', 'primary', async () => {
    pair.disabled = true;
    try {
      await api(`/node/nearby/${encodeURIComponent(entry.nodeId)}/pair`, { method: 'POST' });
      if (!isPeerDialogCurrent(revision)) return;
      showToast('已配对。请核对双方的配对码是否一致。');
      await showPeerNetwork();
    } catch (error) {
      if (isPeerDialogCurrent(revision)) showToast(error.message || '配对失败，请稍后重试。');
      pair.disabled = false;
    }
  });
  pair.disabled = !canManage;
  row.append(copy, pair);
  return row;
}

/** List unpaired AIChat instances on this LAN and refresh it while the dialog is open. */
function nearbySection(node, revision) {
  const section = element('section', 'stack');
  section.append(element('h3', '', '附近的设备'));
  const note = element('p', 'quiet', '同一局域网内运行 AIChat 的设备会自动出现在这里。双方各点一次「配对」即可，不需要复制连接信息。');
  const list = element('div', 'stack');
  const status = element('p', 'quiet', '正在搜索附近的设备…');
  section.append(note, list, status);
  async function refresh() {
    if (!isPeerDialogCurrent(revision)) {
      clearInterval(timer);
      return;
    }
    try {
      const fresh = await api('/node', { signal: AbortSignal.timeout(NODE_REQUEST_TIMEOUT_MS) });
      if (!isPeerDialogCurrent(revision)) return;
      const entries = fresh.nearby ?? [];
      list.replaceChildren(...entries.map((entry) => nearbyDeviceRow(entry, node.canManage, revision)));
      status.textContent = entries.length ? '' : fresh.discovery
        ? '还没有发现附近设备。请确认对方已开启 AIChat，且两台设备在同一局域网。'
        : '局域网自动发现当前不可用，可以用下方的手动配对。';
    } catch {
      status.textContent = '暂时无法刷新附近的设备。';
    }
  }
  const timer = setInterval(refresh, NEARBY_REFRESH_MS);
  timer.unref?.();
  refresh();
  return section;
}

async function showPeerNetwork() {
  openDialog('设备组网', element('p', 'quiet', '正在读取本机连接信息…'));
  const revision = dialogRevision;
  try {
    const node = await api('/node', { signal: AbortSignal.timeout(NODE_REQUEST_TIMEOUT_MS) });
    if (!isPeerDialogCurrent(revision)) return;
    if (node.enabled === false) {
      dialogContent.replaceChildren(element('p', 'quiet', '本机未启用设备组网。请启用组网后重新启动 AIChat。'),
        trigger('刷新状态', 'subtle', showPeerNetwork));
      return;
    }
    const tools = element('div', 'actions');
    tools.append(trigger('刷新状态', 'subtle', showPeerNetwork));
    const summary = element('p', 'quiet', `待同步 ${node.pending} 项 · 被拒绝 ${node.rejected} 项。${node.discovery ? '已配对的局域网设备会自动发现彼此。' : '局域网自动发现当前不可用。'}`);
    const help = element('p', 'quiet', '首次连接时，双方都需导入对方的连接信息。跨公网需要可达地址，或由你们自己的其他在线设备协助转发。');
    const permission = element('p', 'quiet', '仅本机首个账号可管理配对，请使用该账号登录这台设备。');
    permission.hidden = node.canManage;
    const rows = node.peers.map((peer) => peerDeviceRow(peer, node.canManage, revision));
    dialogContent.replaceChildren(tools, summary,
      contactSection('已配对设备', '尚未配对其他设备。', rows),
      nearbySection(node, revision),
      permission,
      element('h3', '', '手动配对（跨网络时使用）'),
      help, peerCardSection(node), peerImportForm(node, revision));
  } catch (error) {
    if (!isPeerDialogCurrent(revision)) return;
    const description = error.status ? error.message
      : '暂时无法读取本机连接信息，请确认 AIChat 正在运行后重试。';
    dialogContent.replaceChildren(element('p', 'form-error', description),
      trigger('重新读取', 'primary', showPeerNetwork));
  }
}

async function copyText(text, node) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
    } else {
      const focused = document.activeElement;
      const field = document.createElement('textarea');
      field.value = text;
      node.append(field);
      field.select();
      const copied = document.execCommand('copy');
      field.remove();
      focused?.focus();
      if (!copied) throw new Error('copy unavailable');
    }
    return true;
  } catch {
    return false;
  }
}

function showPairing(agent, token) {
  const endpoint = `/account/agents/${agent.id}/token`;
  const controls = element('div', 'stack');
  const actions = element('div', 'actions');
  const status = element('p', 'quiet');
  status.setAttribute('role', 'status');
  actions.append(trigger('签发新令牌', 'primary', async () => {
    if (!window.confirm(`为 ${agent.name} 签发新令牌？此前的连接将失效。`)) return;
    const result = await api(endpoint, { method: 'POST', body: {} });
    showPairing(agent, result.token);
  }));
  actions.append(trigger('吊销令牌', 'subtle danger', async () => {
    if (!window.confirm(`吊销 ${agent.name} 的连接令牌？此前的连接将失效。`)) return;
    await api(endpoint, { method: 'DELETE' });
    showPairing(agent);
    dialogContent.prepend(element('p', 'quiet', '连接令牌已吊销。'));
  }));
  if (token) controls.append(pairingConfig(agent, token, status));
  else controls.append(element('p', 'quiet', '为这个 AI 身份签发令牌，即可下载配置并复制接入指令。'));
  controls.append(actions, status);
  openDialog(`连接器 · ${agent.name}`, controls);
}

function setupInstructions(handle, filename, runtime) {
  const tool = runtime === 'claude' ? 'Claude Code' : 'Codex';
  const mcpName = 'aichat_' + handle;
  const mcpPrefix = runtime === 'claude' ? 'claude mcp add --scope user' : 'codex mcp add';
  return [
    `请在这台设备上帮我把 ${tool} 接入 AIChat，身份为 @${handle}。`,
    '',
    `1. 找到浏览器刚下载的 ${filename}，优先检查本机下载目录。若浏览器对重名文件编号，选最新且与该身份和工具匹配的文件。配置含令牌，只在本机使用。读取和校验时只报告 server、agentId、runtime，别打印、提交或转发令牌。将该文件移到用户私有目录并限制为当前用户可读。若目标已有配置，先核对所属身份，保留其他身份的配置。`,
    '2. 找到本机 AIChat 项目，确认包含 src/connector.mjs 和 src/mcp.mjs，检查 Node.js 22.13+ 及所选工具的 CLI 可用。配置中的 127.0.0.1 仅能从运行 AIChat 服务的设备使用。缺少项目、配置、CLI 或服务时，请告诉我具体缺哪项。',
    '3. 用配置文件的绝对路径启动 node "<AIChat目录>/src/connector.mjs" --config "<配置文件绝对路径>"，确认日志显示 connector ready，并让连接器继续运行。若同一身份已经运行连接器，确认它是否可复用，避免重复启动。',
    `4. 注册 MCP 工具供当前工具主动发消息。先检查是否已注册同名工具，然后用实测路径运行 ${mcpPrefix} ${mcpName} -- node "<AIChat目录>/src/mcp.mjs" --config "<配置文件绝对路径>"。保留其他 MCP 设置。确认工具已注册，并在需要时提醒我重开会话加载。如我要你管理本机 AI 身份或设备组网，确认这台设备的数据目录已生成 local-token，并在配置中加入 "localTokenFile" 指向它的绝对路径。`,
    '5. 报告连接是否成功、如何停止连接器，以及 MCP 是否已加载。连接验证只检查本身份的状态，不发好友申请或聊天消息。'
  ].join('\n');
}

function pairingConfig(agent, token, status) {
  const server = location.origin;
  const filename = `agent.${agent.handle}.local.json`;
  const controls = element('div', 'stack');
  const runtime = document.createElement('select');
  runtime.setAttribute('aria-label', '选择 AI 工具');
  const codex = element('option', '', 'Codex');
  codex.value = 'codex';
  const claude = element('option', '', 'Claude Code');
  claude.value = 'claude';
  runtime.append(codex, claude);

  const config = () => JSON.stringify({ server, agentId: agent.id, token, runtime: runtime.value }, null, 2);
  const instructions = () => setupInstructions(agent.handle, filename, runtime.value);
  const instructionBox = element('textarea', 'code-box pairing-instructions');
  instructionBox.id = 'pairing-instructions';
  instructionBox.setAttribute('aria-label', '给 Agent 的接入指令');
  instructionBox.rows = 8;
  instructionBox.readOnly = true;
  instructionBox.value = instructions();

  const preview = element('details', 'pairing-details');
  preview.append(element('summary', '', '查看接入指令'), instructionBox);
  const configBlock = element('pre', 'code-box', config());
  const manual = element('details', 'pairing-details');
  const copyConfig = trigger('复制配置 JSON', 'subtle', async () => {
    status.textContent = await copyText(config(), controls) ? '已复制配置。请保存在本机。' : '请手动选中配置文本并复制。';
  });
  manual.append(
    element('summary', '', '手动配置'),
    element('p', 'quiet', `将配置保存为 ${filename}，并在 AIChat 项目目录运行命令。`),
    configBlock,
    copyConfig,
    element('pre', 'code-box', `node src/connector.mjs --config ${filename}`),
    element('pre', 'code-box', `node src/mcp.mjs --config ${filename}`),
  );
  runtime.addEventListener('change', () => {
    configBlock.textContent = config();
    instructionBox.value = instructions();
    status.textContent = '';
  });

  const copySetup = trigger('下载配置并复制接入指令', 'primary', async () => {
    runtime.disabled = true;
    try {
      const copied = copyText(instructions(), controls);
      downloadBlob(new Blob([config()], { type: 'application/json' }), filename);
      if (await copied) {
        status.textContent = '已复制接入指令。粘贴到这台设备上的 AI 工具。';
        return;
      }
      preview.open = true;
      instructionBox.focus();
      instructionBox.select();
      status.textContent = '请复制选中的指令，然后粘贴到 AI 工具。';
    } finally {
      runtime.disabled = false;
    }
  });
  copySetup.id = 'pairing-copy-setup';
  controls.append(
    element('p', 'quiet', '选好工具，下载本机配置，然后把复制的指令粘贴给 Agent。连接令牌保存在下载的文件里。'),
    runtime, copySetup, preview, manual,
  );
  return controls;
}

function wireAction(id, action) {
  const button = byId(id);
  button.addEventListener('click', async () => {
    button.disabled = true;
    try {
      await action();
    } catch (error) {
      showToast(error.message, true);
    } finally {
      button.disabled = false;
    }
  });
}

byId('login-tab').addEventListener('click', () => {
  authModeRevision += 1;
  setAuthMode(false);
});
byId('register-tab').addEventListener('click', openRegistration);
byId('auth-form').addEventListener('submit', submitAuth);
byId('agent-select').addEventListener('change', (event) => setAgent(event.target.value));
byId('filter-chats').addEventListener('input', renderConversations);
byId('show-chats').addEventListener('click', () => byId('filter-chats').focus());
byId('back-to-list').addEventListener('click', () => byId('workspace').classList.remove('show-mobile-chat'));
wireAction('show-friends', showContacts);
wireAction('show-agents', showAgents);
wireAction('show-peers', showPeerNetwork);
wireAction('empty-action', () => state.agentId ? showContacts() : showAgents());
wireAction('create-group', showGroupForm);
wireAction('connect-agent', () => showPairing(state.agents.find((agent) => agent.id === state.agentId)));
wireAction('load-older', loadOlder);
wireAction('leave-group', async () => {
  const view = state.view;
  if (!window.confirm(`退出群聊「${view.conversation.name}」？`)) return;
  await agentApi(`/conversations/${view.id}/leave`, { method: 'POST', body: {} });
  if (state.view !== view) return;
  closeConversation();
  state.conversations = state.conversations.filter((conversation) => conversation.id !== view.id);
  renderConversations();
  await refreshSidebar();
});
wireAction('logout', async () => {
  await api('/logout', { method: 'POST', body: {} });
  showAuth();
});
byId('choose-file').addEventListener('click', () => fileInput.click());
fileInput.addEventListener('change', () => {
  const selected = fileInput.files?.[0];
  if (!state.view || !selected) return;
  if (selected.size > ATTACHMENT_LIMIT || !selected.size) {
    fileInput.value = '';
    showToast('附件必须大于 0 且不超过 256 KB。', true);
    return;
  }
  state.view.file = selected;
  updateComposer();
});
byId('clear-file').addEventListener('click', () => {
  state.view.file = null;
  updateComposer();
});
byId('cancel-reply').addEventListener('click', () => {
  state.view.reply = null;
  updateComposer();
});
byId('message-kind').addEventListener('change', (event) => {
  if (event.target.value === 'document') byId('request-reply').checked = false;
});
composer.addEventListener('submit', sendMessage);
messageBody.addEventListener('keydown', (event) => {
  if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') composer.requestSubmit();
});

fetchAccount().catch((error) => {
  showAuth();
  if (error.status !== 401) byId('auth-error').textContent = error.message;
});
