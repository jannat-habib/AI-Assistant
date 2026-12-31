const _metaApiBase = document.querySelector('meta[name="api-base-url"]');
const _configuredApiBase = _metaApiBase ? (_metaApiBase.getAttribute('content') || '').trim().replace(/\/+$/, '') : '';
const API_BASE = _configuredApiBase || (
  (window.location.hostname === '127.0.0.1' || window.location.hostname === 'localhost')
    ? ('http://' + window.location.hostname + ':5000')
    : ''
);

const ACTIVE_CHAT_STORAGE_PREFIX = 'voicemate_active_chat_id_';
const WELCOME_MESSAGE = "Hello! I'm AI Assistant. How can I help you?";

const VOICE_AUTO_SPEAK_KEY = 'voicemate_auto_speak';
const VOICE_LANG_KEY = 'voicemate_lang';
const VOICE_GENDER_KEY = 'voicemate_voice_pref';

const SpeechRecognitionCtor = window.SpeechRecognition || window.webkitSpeechRecognition || null;
const mediaRecorderSupported = typeof navigator !== 'undefined' && navigator.mediaDevices && typeof navigator.mediaDevices.getUserMedia === 'function' && typeof window.MediaRecorder !== 'undefined';
const ttsSupported = typeof window !== 'undefined' && 'speechSynthesis' in window && typeof SpeechSynthesisUtterance !== 'undefined';

let currentUser = null;
let authMode = 'register'; // 'login' | 'register'
let activeChatId = null;
let activeChatTitle = 'New Chat';
let chatList = [];
let isSending = false;
let openRequestToken = 0;

let autoSpeakEnabled = true;
let voiceState = 'idle'; // 'idle' | 'listening' | 'processing' | 'speaking' | 'error'
let voiceConversationActive = false;
let dictationActive = false;
let activeRecognition = null;
let activeRecorderState = null;
let forceAudioFallback = !SpeechRecognitionCtor;
let voiceTurnLocked = false;
let voiceRestartTimer = null;
let dictationBaseText = '';
let currentSpeakingBtn = null;
let speechPlaybackToken = 0;
let speechKeepAliveTimer = null;
let speechStartDelayTimer = null;
let speechWatchdogTimer = null;
let lastVoiceTurnDisplay = '';
let availableVoices = [];

if (ttsSupported) {
  availableVoices = window.speechSynthesis.getVoices() || [];
  if (typeof window.speechSynthesis.onvoiceschanged !== 'undefined') {
    window.speechSynthesis.onvoiceschanged = () => {
      availableVoices = window.speechSynthesis.getVoices() || [];
    };
  }
}

function getActiveStorageKey(){
  return currentUser ? (ACTIVE_CHAT_STORAGE_PREFIX + String(currentUser.id)) : null;
}

function createSvgIcon(shapes){
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  shapes.forEach(spec => {
    const el = document.createElementNS(ns, spec.tag);
    Object.keys(spec.attrs).forEach(k => el.setAttribute(k, spec.attrs[k]));
    svg.appendChild(el);
  });
  return svg;
}

async function apiFetch(path, options = {}, timeoutMs = 30000){
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(API_BASE + path, {
      ...options,
      credentials: 'include',
      signal: controller.signal
    });
  } catch (err) {
    if (err && err.name === 'AbortError') {
      throw new Error('Backend server timed out. Please make sure Flask is running on port 5000.');
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function showPage(id){
  document.querySelectorAll('.page').forEach(p => p.classList.remove('active'));
  const page = document.getElementById(id);
  if (page) page.classList.add('active');
  document.querySelectorAll('.nav button').forEach(b => b.classList.remove('active'));
  const nav = document.getElementById('nav-' + id);
  if (nav) nav.classList.add('active');
}

// ==================================================
// AUTHENTICATION UI & SESSION FLOW
// ==================================================

function setAuthModalError(message){
  const el = document.getElementById('authError');
  if (!el) return;
  el.textContent = message || '';
  el.classList.toggle('visible', Boolean(message));
}

function setAuthMode(mode){
  authMode = mode === 'login' ? 'login' : 'register';

  const tabLogin = document.getElementById('authTabLogin');
  const tabReg = document.getElementById('authTabRegister');
  const titleEl = document.getElementById('authModalTitle');
  const subEl = document.getElementById('authModalSub');
  const submitBtn = document.getElementById('authSubmitBtn');
  const passInput = document.getElementById('authPassword');
  const nameField = document.getElementById('authUsernameField');
  const nameInput = document.getElementById('authUsername');
  const switchText = document.getElementById('authSwitchText');
  const switchLink = document.getElementById('authSwitchLink');

  if (tabLogin) tabLogin.classList.toggle('active', authMode === 'login');
  if (tabReg) tabReg.classList.toggle('active', authMode === 'register');

  if (authMode === 'login') {
    if (titleEl) titleEl.textContent = 'Sign In to AI Assistant';
    if (subEl) subEl.textContent = 'Sign in with your email and password.';
    if (submitBtn) submitBtn.textContent = 'Sign In';
    if (passInput) passInput.setAttribute('autocomplete', 'current-password');
    if (nameField) nameField.style.display = 'none';
    if (nameInput) nameInput.required = false;
    if (switchText) switchText.textContent = "Don't have an account?";
    if (switchLink) switchLink.textContent = 'Register';
  } else {
    if (titleEl) titleEl.textContent = 'Create Your Account';
    if (subEl) subEl.textContent = 'Create your account with your name, email, and password.';
    if (submitBtn) submitBtn.textContent = 'Create Account';
    if (passInput) passInput.setAttribute('autocomplete', 'new-password');
    if (nameField) nameField.style.display = 'flex';
    if (nameInput) nameInput.required = true;
    if (switchText) switchText.textContent = 'Already have an account?';
    if (switchLink) switchLink.textContent = 'Sign In';
  }

  setAuthModalError('');
}

function openAuthModal(mode = 'register', message = ''){
  setAuthMode(mode);
  if (message) setAuthModalError(message);
  const modal = document.getElementById('authModal');
  if (modal) modal.classList.add('open');
  const targetInput = document.getElementById(mode === 'login' ? 'authEmail' : 'authUsername');
  if (targetInput) targetInput.focus();
}

function closeAuthModal(){
  if (!currentUser) return;
  const modal = document.getElementById('authModal');
  if (modal) modal.classList.remove('open');
  setAuthModalError('');
}

function updateAuthUI(){
  const userBadge = document.getElementById('userBadge');
  const openAuthBtn = document.getElementById('openAuthBtn');
  const logoutBtn = document.getElementById('logoutBtn');
  const onlineText = document.getElementById('sidebarAuthLabel');

  document.body.classList.toggle('authenticated', Boolean(currentUser));

  if (currentUser) {
    if (userBadge) {
      userBadge.textContent = currentUser.username;
      userBadge.style.display = 'inline-flex';
    }
    if (openAuthBtn) openAuthBtn.style.display = 'none';
    if (logoutBtn) logoutBtn.style.display = 'inline-flex';
    if (onlineText) onlineText.textContent = currentUser.username;
  } else {
    if (userBadge) {
      userBadge.textContent = '';
      userBadge.style.display = 'none';
    }
    if (openAuthBtn) openAuthBtn.style.display = 'none';
    if (logoutBtn) logoutBtn.style.display = 'none';
    if (onlineText) onlineText.textContent = 'Signed out';
  }
}

function handleUnauthorized(message = 'Please register or sign in to continue.'){
  endVoiceConversation();
  currentUser = null;
  chatList = [];
  setActiveChat(null, 'New Chat');
  showWelcomeMessage();
  renderChatHistoryMessage('Sign in to view your saved chats.');
  updateAuthUI();
  openAuthModal('register', message);
}

async function checkSession(){
  try {
    const res = await apiFetch('/api/auth/me', { method: 'GET' }, 10000);
    if (res.status === 401) {
      currentUser = null;
      updateAuthUI();
      renderChatHistoryMessage('Sign in to view your saved chats.');
      openAuthModal('register');
      return false;
    }
    const data = await res.json();
    if (!res.ok || !data.authenticated || !data.user) {
      currentUser = null;
      updateAuthUI();
      renderChatHistoryMessage('Sign in to view your saved chats.');
      openAuthModal('register');
      return false;
    }
    currentUser = data.user;
    updateAuthUI();
    closeAuthModal();
    await loadChats({ restoreActive: true });
    return true;
  } catch (err) {
    console.error('Session check error:', err);
    currentUser = null;
    updateAuthUI();
    openAuthModal('register', 'Unable to reach backend. Check that Flask is running on port 5000.');
    return false;
  }
}

async function handleAuthSubmit(event){
  event.preventDefault();
  const nameInput = document.getElementById('authUsername');
  const emailInput = document.getElementById('authEmail');
  const passInput = document.getElementById('authPassword');
  const submitBtn = document.getElementById('authSubmitBtn');
  const name = nameInput ? nameInput.value.trim() : '';
  const email = emailInput ? emailInput.value.trim() : '';
  const password = passInput ? passInput.value : '';

  if (authMode === 'register' && !name) {
    setAuthModalError('Please enter your name.');
    return;
  }
  if (!email || !password) {
    setAuthModalError('Please enter both email and password.');
    return;
  }

  if (submitBtn) submitBtn.disabled = true;
  setAuthModalError('');

  try {
    const endpoint = authMode === 'register' ? '/api/auth/register' : '/api/auth/login';
    const payload = authMode === 'register'
      ? { name, email, password }
      : { email, password };

    const res = await apiFetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    }, 15000);
    const data = await res.json();
    if (!res.ok) {
      throw new Error(data.error || 'Authentication failed');
    }

    currentUser = data.user;
    if (passInput) passInput.value = '';
    setActiveChat(null, 'New Chat');
    showWelcomeMessage();
    updateAuthUI();
    closeAuthModal();
    await loadChats({ restoreActive: true });
  } catch (err) {
    setAuthModalError(err.message);
  } finally {
    if (submitBtn) submitBtn.disabled = false;
  }
}

async function logoutUser(){
  endVoiceConversation();
  try {
    await apiFetch('/api/auth/logout', { method: 'POST' }, 10000);
  } catch (err) {
    console.error('Logout error:', err);
  }
  currentUser = null;
  chatList = [];
  activeChatId = null;
  setActiveChat(null, 'New Chat');
  showWelcomeMessage();
  renderChatHistoryMessage('Sign in to view your saved chats.');
  updateAuthUI();
  openAuthModal('login', 'Signed out successfully.');
}

// ==================================================
// CHAT MANAGEMENT & SAFE DOM RENDERING
// ==================================================

function setActiveChat(id, title){
  activeChatId = id;
  activeChatTitle = title || 'New Chat';
  const badge = document.getElementById('activeChatTitle');
  if (badge) {
    badge.textContent = activeChatTitle;
    badge.title = activeChatTitle;
  }
  const renameBtn = document.getElementById('renameActiveBtn');
  if (renameBtn) {
    renameBtn.disabled = activeChatId === null;
    renameBtn.style.opacity = activeChatId === null ? '0.5' : '1';
  }
  const key = getActiveStorageKey();
  if (key) {
    try {
      if (activeChatId !== null) {
        localStorage.setItem(key, String(activeChatId));
      } else {
        localStorage.removeItem(key);
      }
    } catch (e) {}
  }
  updateActiveChatHighlight();
}

function updateActiveChatHighlight(){
  document.querySelectorAll('.chat-item[data-chat-id]').forEach(el => {
    const id = Number(el.getAttribute('data-chat-id'));
    el.classList.toggle('active', activeChatId !== null && id === activeChatId);
  });
}

function showWelcomeMessage(){
  const box = document.getElementById('chatBox');
  if (!box) return;
  box.replaceChildren();
  const welcome = document.createElement('div');
  welcome.className = 'msg ai';
  welcome.textContent = WELCOME_MESSAGE;
  box.appendChild(welcome);
  box.scrollTop = box.scrollHeight;
}

function buildChatItemElement(chat){
  const row = document.createElement('div');
  row.className = 'chat-item' + (activeChatId !== null && chat.id === activeChatId ? ' active' : '');
  row.setAttribute('data-chat-id', String(chat.id));
  row.setAttribute('role', 'button');
  row.setAttribute('tabindex', '0');
  row.title = chat.title || 'New Chat';
  row.addEventListener('click', () => {
    openChat(chat.id);
    const mobilePanel = document.getElementById('mobileChatHistory');
    if (mobilePanel) mobilePanel.classList.remove('open');
  });
  row.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      openChat(chat.id);
    }
  });

  const titleSpan = document.createElement('span');
  titleSpan.className = 'chat-item-title';
  titleSpan.textContent = chat.title || 'New Chat';
  row.appendChild(titleSpan);

  const actions = document.createElement('div');
  actions.className = 'chat-item-actions';

  const renameBtn = document.createElement('button');
  renameBtn.type = 'button';
  renameBtn.className = 'chat-item-icon-btn';
  renameBtn.title = 'Rename chat';
  renameBtn.setAttribute('aria-label', 'Rename chat');
  renameBtn.appendChild(createSvgIcon([
    { tag: 'path', attrs: { d: 'M12 20h9' } },
    { tag: 'path', attrs: { d: 'M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z' } }
  ]));
  renameBtn.addEventListener('click', (e) => renameChat(chat.id, chat.title || 'New Chat', e));

  const deleteBtn = document.createElement('button');
  deleteBtn.type = 'button';
  deleteBtn.className = 'chat-item-icon-btn danger';
  deleteBtn.title = 'Delete chat';
  deleteBtn.setAttribute('aria-label', 'Delete chat');
  deleteBtn.appendChild(createSvgIcon([
    { tag: 'path', attrs: { d: 'M3 6h18' } },
    { tag: 'path', attrs: { d: 'M8 6V4h8v2' } },
    { tag: 'path', attrs: { d: 'M19 6l-1 14H6L5 6' } }
  ]));
  deleteBtn.addEventListener('click', (e) => deleteChat(chat.id, chat.title || 'New Chat', e));

  actions.appendChild(renameBtn);
  actions.appendChild(deleteBtn);
  row.appendChild(actions);

  return row;
}

function renderChatHistory(chats){
  const containers = [
    document.getElementById('chatHistoryList'),
    document.getElementById('mobileChatHistory')
  ].filter(Boolean);

  containers.forEach(container => {
    container.replaceChildren();
    if (!chats || chats.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'history-empty';
      empty.textContent = 'No conversations yet. Click New Chat to start.';
      container.appendChild(empty);
      return;
    }
    chats.forEach(chat => {
      container.appendChild(buildChatItemElement(chat));
    });
  });
}

function renderChatHistoryMessage(message){
  const containers = [
    document.getElementById('chatHistoryList'),
    document.getElementById('mobileChatHistory')
  ].filter(Boolean);

  containers.forEach(container => {
    container.replaceChildren();
    const err = document.createElement('div');
    err.className = 'history-empty';
    err.textContent = message;
    container.appendChild(err);
  });
}

function toggleMobileHistory(){
  const panel = document.getElementById('mobileChatHistory');
  if (panel) panel.classList.toggle('open');
}

async function loadChats(options = {}){
  if (!currentUser) {
    renderChatHistoryMessage('Sign in to view your saved chats.');
    return;
  }
  try {
    const response = await apiFetch('/api/chats?limit=50&offset=0', { method: 'GET' }, 15000);
    if (response.status === 401) {
      handleUnauthorized();
      return;
    }
    const data = await response.json();
    if (!response.ok) {
      throw new Error(data.error || 'Could not load chat history');
    }
    chatList = Array.isArray(data.chats) ? data.chats : [];
    renderChatHistory(chatList);

    if (options.restoreActive) {
      let savedId = null;
      const key = getActiveStorageKey();
      if (key) {
        try {
          const raw = localStorage.getItem(key);
          if (raw) savedId = Number(raw);
        } catch (e) {}
      }

      if (savedId && chatList.some(c => c.id === savedId)) {
        await openChat(savedId, { switchPage: false });
      } else {
        setActiveChat(null, 'New Chat');
      }
    }
  } catch (error) {
    console.error('Load chats error:', error);
    renderChatHistoryMessage('Unable to load history. Check that Flask is running.');
  }
}

async function createNewChat(options = {}){
  if (!currentUser) {
    openAuthModal('login', 'Please sign in to create a chat.');
    return null;
  }
  const shouldSwitchPage = options.switchPage !== false;
  const shouldFocus = options.focus !== false;
  try {
    const response = await apiFetch('/api/chats', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    }, 15000);
    if (response.status === 401) {
      handleUnauthorized();
      return null;
    }
    const data = await response.json();
    if (!response.ok) {
      throw new Error(data.error || 'Could not create new chat');
    }

    openRequestToken++;
    setActiveChat(data.chat_id, data.title || 'New Chat');
    showWelcomeMessage();
    if (shouldSwitchPage) showPage('chat');

    const mobilePanel = document.getElementById('mobileChatHistory');
    if (mobilePanel) mobilePanel.classList.remove('open');

    const inp = document.getElementById('chatInput');
    if (shouldFocus && inp) inp.focus();

    await loadChats();
    return data.chat_id;
  } catch (error) {
    console.error('New chat error:', error);
    if (shouldSwitchPage) showPage('chat');
    const box = document.getElementById('chatBox');
    if (box) {
      const errMsg = document.createElement('div');
      errMsg.className = 'msg ai error';
      errMsg.textContent = 'Error creating new chat: ' + error.message;
      box.appendChild(errMsg);
      box.scrollTop = box.scrollHeight;
    }
    return null;
  }
}

async function openChat(chatId, options = {}){
  if (!currentUser) {
    openAuthModal('login', 'Please sign in to open conversations.');
    return;
  }
  const shouldSwitchPage = options.switchPage !== false;
  const myToken = ++openRequestToken;
  if (shouldSwitchPage) showPage('chat');

  const existing = chatList.find(c => c.id === chatId);
  setActiveChat(chatId, existing ? existing.title : 'Loading...');

  const box = document.getElementById('chatBox');
  if (box) {
    box.replaceChildren();
    const loading = document.createElement('div');
    loading.className = 'msg ai loading';
    loading.textContent = 'Loading conversation...';
    box.appendChild(loading);
  }

  try {
    const response = await apiFetch('/api/chats/' + encodeURIComponent(chatId) + '?limit=200&offset=0', { method: 'GET' }, 15000);
    if (response.status === 401) {
      handleUnauthorized();
      return;
    }
    const data = await response.json();
    if (!response.ok) {
      throw new Error(data.error || 'Could not load conversation');
    }
    if (myToken !== openRequestToken) return;

    setActiveChat(data.chat.id, data.chat.title || 'New Chat');
    if (!box) return;
    box.replaceChildren();

    const messages = Array.isArray(data.messages) ? data.messages : [];
    if (messages.length === 0) {
      showWelcomeMessage();
      return;
    }

    messages.forEach(msg => {
      const div = document.createElement('div');
      if (msg.role === 'user') {
        div.className = 'msg me';
        div.textContent = msg.content;
      } else {
        div.className = 'msg ai';
        renderFormattedMarkdown(div, msg.content);
        attachSpeechControls(div, msg.content);
      }
      box.appendChild(div);
    });
    box.scrollTop = box.scrollHeight;
  } catch (error) {
    if (myToken !== openRequestToken) return;
    console.error('Open chat error:', error);
    if (box) {
      box.replaceChildren();
      const errDiv = document.createElement('div');
      errDiv.className = 'msg ai error';
      errDiv.textContent = 'Error loading conversation: ' + error.message;
      box.appendChild(errDiv);
    }
  }
}

async function renameChat(chatId, currentTitle, event){
  if (event) event.stopPropagation();
  if (!currentUser) {
    openAuthModal('login', 'Please sign in first.');
    return;
  }
  const nextTitle = prompt('Rename conversation:', currentTitle);
  if (nextTitle === null) return;
  const trimmed = nextTitle.trim();
  if (!trimmed) return;

  try {
    const response = await apiFetch('/api/chats/' + encodeURIComponent(chatId), {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: trimmed })
    }, 15000);
    if (response.status === 401) {
      handleUnauthorized();
      return;
    }
    const data = await response.json();
    if (!response.ok) {
      throw new Error(data.error || 'Could not rename chat');
    }
    if (activeChatId === chatId) {
      setActiveChat(chatId, data.title);
    }
    await loadChats();
  } catch (error) {
    console.error('Rename chat error:', error);
    alert('Could not rename conversation: ' + error.message);
  }
}

function renameActiveChat(){
  if (activeChatId === null) return;
  renameChat(activeChatId, activeChatTitle);
}

async function deleteChat(chatId, title, event){
  if (event) event.stopPropagation();
  if (!currentUser) {
    openAuthModal('login', 'Please sign in first.');
    return;
  }
  const confirmed = confirm('Delete "' + title + '" and all its messages? This cannot be undone.');
  if (!confirmed) return;

  try {
    const response = await apiFetch('/api/chats/' + encodeURIComponent(chatId), {
      method: 'DELETE'
    }, 15000);
    if (response.status === 401) {
      handleUnauthorized();
      return;
    }
    const data = await response.json();
    if (!response.ok) {
      throw new Error(data.error || 'Could not delete chat');
    }
    if (activeChatId === chatId) {
      openRequestToken++;
      setActiveChat(null, 'New Chat');
      showWelcomeMessage();
    }
    await loadChats();
  } catch (error) {
    console.error('Delete chat error:', error);
    alert('Could not delete conversation: ' + error.message);
  }
}

function sendHomeMessage(){
  const input = document.getElementById('homeInput');
  const value = input ? input.value.trim() : '';
  if (!currentUser) {
    openAuthModal('login', 'Please sign in to chat with AI Assistant.');
    return;
  }
  showPage('chat');
  if (value) {
    document.getElementById('chatInput').value = value;
    input.value = '';
    sendMsg();
  } else {
    document.getElementById('chatInput').focus();
  }
}

function appendInlineMarkdown(parent, lineText){
  const tokenRegex = /(\*\*[^*]+\*\*|\*[^*]+\*)/g;
  let lastIdx = 0;
  let match;
  while ((match = tokenRegex.exec(lineText)) !== null) {
    if (match.index > lastIdx) {
      parent.appendChild(document.createTextNode(lineText.slice(lastIdx, match.index)));
    }
    const token = match[0];
    if (token.startsWith('**') && token.endsWith('**') && token.length > 4) {
      const strong = document.createElement('strong');
      strong.textContent = token.slice(2, -2);
      parent.appendChild(strong);
    } else if (token.startsWith('*') && token.endsWith('*') && token.length > 2) {
      const em = document.createElement('em');
      em.textContent = token.slice(1, -1);
      parent.appendChild(em);
    } else {
      parent.appendChild(document.createTextNode(token));
    }
    lastIdx = tokenRegex.lastIndex;
  }
  if (lastIdx < lineText.length) {
    parent.appendChild(document.createTextNode(lineText.slice(lastIdx)));
  }
}

function renderFormattedMarkdown(container, rawText){
  container.replaceChildren();
  const text = typeof rawText === 'string' ? rawText : '';
  const lines = text.split('\n');
  lines.forEach((line, index) => {
    if (line.startsWith('### ')) {
      const h3 = document.createElement('h3');
      appendInlineMarkdown(h3, line.slice(4));
      container.appendChild(h3);
    } else if (line.startsWith('## ')) {
      const h2 = document.createElement('h2');
      appendInlineMarkdown(h2, line.slice(3));
      container.appendChild(h2);
    } else {
      appendInlineMarkdown(container, line);
    }
    if (index < lines.length - 1) {
      container.appendChild(document.createElement('br'));
    }
  });
}

async function sendMsg(event, options = {}){
  if (event) event.preventDefault();
  if (!currentUser) {
    openAuthModal('login', 'Please sign in to send messages.');
    return { ok: false, error: 'Authentication required' };
  }
  if (isSending) return { ok: false, error: 'Already sending' };

  const inp = document.getElementById('chatInput');
  const box = document.getElementById('chatBox');
  const sendBtn = document.getElementById('sendBtn');
  const fromVoice = Boolean(options.fromVoice);
  const message = (options.overrideText !== undefined ? options.overrideText : inp.value).trim();

  if (!message) return { ok: false, error: 'Empty message' };

  if (!fromVoice && dictationActive) stopRecognition();
  stopSpeaking({ resumeVoice: false });

  isSending = true;
  if (sendBtn) sendBtn.disabled = true;

  if (fromVoice) {
    setVoiceUIState('processing', 'Thinking...', '');
  }

  const userMsg = document.createElement('div');
  userMsg.className = 'msg me';
  userMsg.textContent = message;
  box.appendChild(userMsg);

  inp.value = '';

  const aiMsg = document.createElement('div');
  aiMsg.className = 'msg ai loading';
  aiMsg.textContent = 'Thinking...';
  box.appendChild(aiMsg);

  box.scrollTop = box.scrollHeight;

  try {
    let requestChatId = activeChatId;
    if (requestChatId === null) {
      const createRes = await apiFetch('/api/chats', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({})
      }, 15000);
      if (createRes.status === 401) {
        aiMsg.remove();
        userMsg.remove();
        handleUnauthorized();
        return { ok: false, error: 'Authentication required' };
      }
      const createData = await createRes.json();
      if (!createRes.ok) {
        throw new Error(createData.error || 'Could not create conversation');
      }
      requestChatId = createData.chat_id;
      setActiveChat(requestChatId, createData.title || 'New Chat');
    }

    const response = await apiFetch('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: message,
        chat_id: requestChatId
      })
    }, 35000);

    if (response.status === 401) {
      aiMsg.remove();
      userMsg.remove();
      handleUnauthorized();
      return { ok: false, error: 'Authentication required' };
    }

    const data = await response.json();
    if (!response.ok) {
      throw new Error(data.error || 'Request failed');
    }

    let playBtn = null;
    if (activeChatId === requestChatId) {
      aiMsg.classList.remove('loading');
      renderFormattedMarkdown(aiMsg, data.reply);
      playBtn = attachSpeechControls(aiMsg, data.reply);
      setActiveChat(data.chat_id, data.title || activeChatTitle);
      box.scrollTop = box.scrollHeight;
    }

    await loadChats();

    isSending = false;
    if (sendBtn) sendBtn.disabled = false;

    if (fromVoice) {
      lastVoiceTurnDisplay = 'You: ' + message + '\nAI: ' + stripMarkdownForSpeech(data.reply);
      const pageResult = document.getElementById('resultText');
      if (pageResult) pageResult.textContent = lastVoiceTurnDisplay;
    }

    if (voiceConversationActive || autoSpeakEnabled) {
      speakText(data.reply, playBtn, {
        autoContinueVoice: voiceConversationActive
      });
    }

    return { ok: true, reply: data.reply, chatId: data.chat_id };

  } catch (error) {
    console.error('Chat error:', error);
    aiMsg.classList.remove('loading');
    aiMsg.classList.add('error');
    aiMsg.textContent = 'Error: ' + error.message;
    box.scrollTop = box.scrollHeight;
    if (voiceConversationActive) {
      setVoiceUIState('error', 'AI error: ' + error.message, '');
      endVoiceConversation({ keepErrorBanner: true });
    }
    return { ok: false, error: error.message };
  } finally {
    isSending = false;
    if (sendBtn) sendBtn.disabled = false;
  }
}

// ==================================================
// VOICE FEATURES: Speech-to-Text, Text-to-Speech,
// and Hands-Free Voice Conversation Mode
// ==================================================

function getSelectedLanguage(){
  const sel = document.getElementById('settingLanguage');
  return sel ? sel.value : 'en-US';
}

function getSelectedVoicePref(){
  const sel = document.getElementById('settingVoice');
  return sel ? sel.value : 'default';
}

function loadVoiceSettings(){
  try {
    const savedAuto = localStorage.getItem(VOICE_AUTO_SPEAK_KEY);
    if (savedAuto !== null) autoSpeakEnabled = savedAuto === 'true';

    const savedLang = localStorage.getItem(VOICE_LANG_KEY);
    const langSel = document.getElementById('settingLanguage');
    if (savedLang && langSel) langSel.value = savedLang;

    const savedVoice = localStorage.getItem(VOICE_GENDER_KEY);
    const voiceSel = document.getElementById('settingVoice');
    if (savedVoice && voiceSel) voiceSel.value = savedVoice;
  } catch (e) {}
  updateAutoSpeakUI();
}

function saveVoiceSettings(){
  try {
    localStorage.setItem(VOICE_LANG_KEY, getSelectedLanguage());
    localStorage.setItem(VOICE_GENDER_KEY, getSelectedVoicePref());
  } catch (e) {}
}

function toggleAutoSpeak(){
  autoSpeakEnabled = !autoSpeakEnabled;
  try {
    localStorage.setItem(VOICE_AUTO_SPEAK_KEY, String(autoSpeakEnabled));
  } catch (e) {}
  if (!autoSpeakEnabled && voiceState === 'speaking') {
    stopSpeaking({ resumeVoice: voiceConversationActive });
  }
  updateAutoSpeakUI();
}

function updateAutoSpeakUI(){
  const btn = document.getElementById('autoSpeakBtn');
  const label = document.getElementById('autoSpeakLabel');
  if (btn) btn.classList.toggle('on', autoSpeakEnabled);
  if (label) label.textContent = autoSpeakEnabled ? 'Auto-Read: On' : 'Auto-Read: Off';
}

function clearVoiceRestartTimer(){
  if (voiceRestartTimer !== null) {
    clearTimeout(voiceRestartTimer);
    voiceRestartTimer = null;
  }
}

function setVoiceUIState(state, statusText, transcript){
  voiceState = state;

  const bar = document.getElementById('voiceStatusBar');
  const barText = document.getElementById('voiceStatusText');
  const barPreview = document.getElementById('voiceTranscriptPreview');
  const finishBtn = document.getElementById('finishRecordBarBtn');
  const stopBtn = document.getElementById('stopSpeakingBarBtn');
  const endBtn = document.getElementById('endVoiceBarBtn');
  const micBtn = document.getElementById('chatMicBtn');
  const hdrBtn = document.getElementById('voiceConvHeaderBtn');
  const hdrLabel = document.getElementById('voiceConvHeaderLabel');

  const pageMic = document.getElementById('voicePageMicBtn');
  const pageHint = document.getElementById('listenText');
  const pageResult = document.getElementById('resultText');
  const pageConvBtn = document.getElementById('voicePageConvBtn');
  const pageDoneBtn = document.getElementById('voicePageDoneBtn');
  const pageStopSpeak = document.getElementById('voicePageStopSpeakBtn');

  const isRecordingFallback = Boolean(activeRecorderState && state === 'listening');
  const shouldShowBar = state !== 'idle' || voiceConversationActive;
  if (bar) {
    bar.classList.remove('visible', 'listening', 'processing', 'speaking', 'error');
    if (shouldShowBar) {
      bar.classList.add('visible');
      if (state !== 'idle') bar.classList.add(state);
    }
  }
  if (barText && statusText !== undefined) barText.textContent = statusText;
  if (barPreview && transcript !== undefined) barPreview.textContent = transcript ? ('"' + transcript + '"') : '';
  if (finishBtn) {
    finishBtn.style.display = isRecordingFallback ? 'inline-flex' : 'none';
    finishBtn.textContent = voiceConversationActive ? 'Send Now' : 'Done';
  }
  if (stopBtn) stopBtn.style.display = state === 'speaking' ? 'inline-flex' : 'none';
  if (endBtn) endBtn.style.display = voiceConversationActive ? 'inline-flex' : 'none';

  if (micBtn) {
    micBtn.classList.toggle('listening', dictationActive || (voiceConversationActive && state === 'listening'));
    micBtn.disabled = voiceConversationActive && (state === 'processing' || state === 'speaking');
  }

  if (hdrBtn) hdrBtn.classList.toggle('active', voiceConversationActive);
  if (hdrLabel) hdrLabel.textContent = voiceConversationActive ? 'End Conversation' : 'Start Voice Conversation';

  if (pageMic) {
    pageMic.classList.remove('listening', 'processing', 'speaking');
    if (state === 'listening' || state === 'processing' || state === 'speaking') {
      pageMic.classList.add(state);
    }
  }
  if (pageHint && statusText !== undefined) {
    pageHint.textContent = state === 'idle' && !voiceConversationActive
      ? 'Click the microphone to start a voice conversation.'
      : statusText;
  }
  if (pageResult && transcript !== undefined) {
    if (transcript) {
      pageResult.textContent = transcript;
    } else if (state === 'idle' && !voiceConversationActive) {
      pageResult.textContent = lastVoiceTurnDisplay;
    }
  }
  if (pageConvBtn) {
    pageConvBtn.classList.toggle('active', voiceConversationActive);
    pageConvBtn.textContent = voiceConversationActive ? 'End Conversation' : 'Start Voice Conversation';
  }
  if (pageDoneBtn) {
    pageDoneBtn.style.display = (isRecordingFallback && voiceConversationActive) ? 'inline-flex' : 'none';
  }
  if (pageStopSpeak) {
    pageStopSpeak.style.display = state === 'speaking' ? 'inline-flex' : 'none';
  }
}

function getSpeechErrorMessage(errCode){
  switch (errCode) {
    case 'not-allowed':
    case 'service-not-allowed':
      return 'Microphone permission denied. Please allow microphone access in your browser settings.';
    case 'audio-capture':
      return 'No microphone detected. Please connect a microphone and try again.';
    case 'no-speech':
      return 'No speech detected. Try speaking a bit closer to the microphone.';
    case 'network':
      return 'Speech recognition network error. Check your internet connection and try again.';
    case 'aborted':
      return '';
    default:
      return 'Speech recognition error (' + (errCode || 'unknown') + '). Please try again.';
  }
}

function stripMarkdownForSpeech(text){
  if (!text || typeof text !== 'string') return '';
  return text
    .replace(/```[\s\S]*?```/g, ' code block omitted ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/\*\*(.*?)\*\*/g, '$1')
    .replace(/\*(.*?)\*/g, '$1')
    .replace(/__(.*?)__/g, '$1')
    .replace(/_(.*?)_/g, '$1')
    .replace(/^\s*[-*•]\s+/gm, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

function chooseBrowserVoice(langCode, voicePref){
  const voices = (availableVoices && availableVoices.length ? availableVoices : (ttsSupported ? window.speechSynthesis.getVoices() : [])) || [];
  if (!voices.length) return null;

  const langPrefix = (langCode || 'en').split('-')[0].toLowerCase();
  const sameLang = voices.filter(v => v.lang && v.lang.toLowerCase().startsWith(langPrefix));
  const pool = sameLang.length ? sameLang : voices;

  if (voicePref === 'female') {
    const match = pool.find(v => /female|zira|hazel|susan|samantha|aria|jenny|sonia|natasha|google uk english female|uzma/i.test(v.name));
    if (match) return match;
  } else if (voicePref === 'male') {
    const match = pool.find(v => /male|david|mark|george|ryan|guy|daniel|google uk english male|asad/i.test(v.name));
    if (match) return match;
  }
  return sameLang[0] || voices[0];
}

function resetSpeakingButton(){
  if (currentSpeakingBtn) {
    currentSpeakingBtn.classList.remove('speaking');
    const lbl = currentSpeakingBtn.querySelector('.tts-label');
    if (lbl) lbl.textContent = 'Play';
    const oldSvg = currentSpeakingBtn.querySelector('svg');
    if (oldSvg) {
      oldSvg.replaceWith(createSvgIcon([
        { tag: 'polygon', attrs: { points: '6 4 20 12 6 20 6 4' } }
      ]));
    }
    currentSpeakingBtn = null;
  }
}

function clearSpeechTimers(){
  if (speechKeepAliveTimer !== null) {
    clearInterval(speechKeepAliveTimer);
    speechKeepAliveTimer = null;
  }
  if (speechStartDelayTimer !== null) {
    clearTimeout(speechStartDelayTimer);
    speechStartDelayTimer = null;
  }
  if (speechWatchdogTimer !== null) {
    clearTimeout(speechWatchdogTimer);
    speechWatchdogTimer = null;
  }
}

function chunkTextForSpeech(text, maxLen = 200){
  if (!text) return [];
  const sentences = text.match(/[^.!?]+[.!?]*\s*/g) || [text];
  const chunks = [];
  let current = '';

  sentences.forEach(part => {
    const piece = part.trim();
    if (!piece) return;
    if ((current + ' ' + piece).trim().length <= maxLen) {
      current = (current + ' ' + piece).trim();
    } else {
      if (current) chunks.push(current);
      if (piece.length <= maxLen) {
        current = piece;
      } else {
        const words = piece.split(/\s+/);
        let sub = '';
        words.forEach(w => {
          if ((sub + ' ' + w).trim().length <= maxLen) {
            sub = (sub + ' ' + w).trim();
          } else {
            if (sub) chunks.push(sub);
            sub = w;
          }
        });
        current = sub;
      }
    }
  });
  if (current) chunks.push(current);
  return chunks;
}

function stopSpeaking(options = {}){
  speechPlaybackToken++;
  clearSpeechTimers();
  clearVoiceRestartTimer();
  if (ttsSupported) {
    try { window.speechSynthesis.cancel(); } catch (e) {}
  }
  resetSpeakingButton();

  if (options.resumeVoice && voiceConversationActive && !isSending) {
    setVoiceUIState('listening', 'Listening...', undefined);
    scheduleNextVoiceTurn();
  } else if (!voiceConversationActive && !dictationActive && voiceState === 'speaking') {
    setVoiceUIState('idle', '', undefined);
  }
}

function speakText(rawText, buttonEl = null, options = {}){
  const autoContinueVoice = Boolean(options.autoContinueVoice);

  if (!ttsSupported) {
    if (autoContinueVoice && voiceConversationActive) {
      setVoiceUIState('error', 'Text-to-Speech is not supported in this browser.', undefined);
      scheduleNextVoiceTurn();
    }
    return;
  }

  const cleanText = stripMarkdownForSpeech(rawText);
  if (!cleanText) {
    if (autoContinueVoice && voiceConversationActive) scheduleNextVoiceTurn();
    return;
  }

  stopRecognition();
  clearVoiceRestartTimer();
  clearSpeechTimers();

  const myToken = ++speechPlaybackToken;
  const wasBusy = window.speechSynthesis.speaking || window.speechSynthesis.pending;
  try { window.speechSynthesis.cancel(); } catch (e) {}
  resetSpeakingButton();

  if (buttonEl) {
    currentSpeakingBtn = buttonEl;
    buttonEl.classList.add('speaking');
    const lbl = buttonEl.querySelector('.tts-label');
    if (lbl) lbl.textContent = 'Stop';
    const oldSvg = buttonEl.querySelector('svg');
    if (oldSvg) {
      oldSvg.replaceWith(createSvgIcon([
        { tag: 'rect', attrs: { x: '6', y: '6', width: '12', height: '12', rx: '2' } }
      ]));
    }
  }

  setVoiceUIState('speaking', 'Speaking...', undefined);

  const chunks = chunkTextForSpeech(cleanText, 200);
  const lang = getSelectedLanguage();
  const chosenVoice = chooseBrowserVoice(lang, getSelectedVoicePref());
  let idx = 0;

  const finishPlayback = () => {
    if (myToken !== speechPlaybackToken) return;
    clearSpeechTimers();
    resetSpeakingButton();
    if (autoContinueVoice && voiceConversationActive && !isSending) {
      scheduleNextVoiceTurn();
    } else if (!voiceConversationActive && !dictationActive) {
      setVoiceUIState('idle', '', undefined);
    }
  };

  speechKeepAliveTimer = setInterval(() => {
    if (myToken !== speechPlaybackToken) {
      clearSpeechTimers();
      return;
    }
    try {
      if (window.speechSynthesis.paused) window.speechSynthesis.resume();
    } catch (e) {}
  }, 4000);

  const speakNextChunk = () => {
    if (myToken !== speechPlaybackToken) return;
    if (idx >= chunks.length) {
      finishPlayback();
      return;
    }

    const chunkText = chunks[idx++];
    const utterance = new SpeechSynthesisUtterance(chunkText);
    utterance.lang = lang;
    if (chosenVoice) utterance.voice = chosenVoice;
    utterance.rate = 1.0;
    utterance.pitch = 1.0;

    let chunkDone = false;
    const advance = () => {
      if (chunkDone || myToken !== speechPlaybackToken) return;
      chunkDone = true;
      if (speechWatchdogTimer !== null) {
        clearTimeout(speechWatchdogTimer);
        speechWatchdogTimer = null;
      }
      speakNextChunk();
    };

    const estMs = Math.max(8000, chunkText.length * 140);
    speechWatchdogTimer = setTimeout(advance, estMs);

    utterance.onend = advance;
    utterance.onerror = (ev) => {
      console.warn('TTS error:', ev && ev.error);
      advance();
    };

    try {
      window.speechSynthesis.speak(utterance);
    } catch (err) {
      console.error('TTS speak failed:', err);
      finishPlayback();
    }
  };

  if (wasBusy) {
    speechStartDelayTimer = setTimeout(() => {
      speechStartDelayTimer = null;
      speakNextChunk();
    }, 70);
  } else {
    speakNextChunk();
  }
}

function attachSpeechControls(aiMsgEl, rawText){
  if (!aiMsgEl || !rawText || !ttsSupported) return null;
  const actions = document.createElement('div');
  actions.className = 'msg-actions';

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'msg-tts-btn';
  btn.setAttribute('aria-label', 'Play or stop AI response');
  btn.appendChild(createSvgIcon([
    { tag: 'polygon', attrs: { points: '6 4 20 12 6 20 6 4' } }
  ]));
  const lbl = document.createElement('span');
  lbl.className = 'tts-label';
  lbl.textContent = 'Play';
  btn.appendChild(lbl);

  btn.addEventListener('click', () => {
    if (currentSpeakingBtn === btn) {
      stopSpeaking({ resumeVoice: voiceConversationActive });
    } else {
      speakText(rawText, btn, { autoContinueVoice: false });
    }
  });

  actions.appendChild(btn);
  aiMsgEl.appendChild(actions);
  return btn;
}

function stopMediaRecorder(cancelRecording){
  const recState = activeRecorderState;
  if (!recState) return;
  activeRecorderState = null;

  if (cancelRecording) recState.cancelled = true;
  if (recState.vadTimer !== null) {
    clearInterval(recState.vadTimer);
    recState.vadTimer = null;
  }
  if (recState.maxTimer !== null) {
    clearTimeout(recState.maxTimer);
    recState.maxTimer = null;
  }
  if (recState.audioCtx) {
    try { recState.audioCtx.close(); } catch (e) {}
    recState.audioCtx = null;
  }
  try {
    if (recState.recorder && recState.recorder.state !== 'inactive') {
      recState.recorder.stop();
    }
  } catch (e) {}
  if (cancelRecording && recState.stream) {
    try { recState.stream.getTracks().forEach(t => t.stop()); } catch (e) {}
    recState.stream = null;
  }
}

function stopRecognition(){
  if (activeRecognition) {
    const rec = activeRecognition;
    activeRecognition = null;
    try { rec.onresult = null; rec.onerror = null; rec.onend = null; rec.abort(); } catch (e) {}
  }
  stopMediaRecorder(true);
  dictationActive = false;
}

function finishActiveVoiceRecording(){
  if (activeRecorderState) {
    activeRecorderState.manualFinish = true;
    stopMediaRecorder(false);
    return;
  }
  if (activeRecognition && dictationActive) {
    try { activeRecognition.stop(); } catch (e) {}
  }
}

function pickRecorderMimeType(){
  if (typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') return '';
  const candidates = [
    'audio/webm;codecs=opus',
    'audio/webm',
    'audio/ogg;codecs=opus',
    'audio/mp4'
  ];
  return candidates.find(t => MediaRecorder.isTypeSupported(t)) || '';
}

function getMicAccessErrorMessage(err){
  const name = err && err.name ? err.name : '';
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError') {
    return 'Microphone permission denied. Please allow microphone access in your browser settings.';
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
    return 'No microphone detected. Please connect a microphone and try again.';
  }
  if (name === 'NotReadableError' || name === 'TrackStartError') {
    return 'Microphone is currently in use by another application.';
  }
  return 'Could not access microphone: ' + (err && err.message ? err.message : 'unknown error');
}

async function startMediaRecorderCapture(mode){
  const isConversation = mode === 'conversation';
  if (!currentUser) {
    openAuthModal('login', 'Please sign in to use voice input.');
    return;
  }
  if (!mediaRecorderSupported) {
    if (isConversation) voiceConversationActive = false;
    dictationActive = false;
    setVoiceUIState('error', 'Voice input is not supported in this browser.', undefined);
    return;
  }

  stopRecognition();
  if (isConversation && (!voiceConversationActive || isSending || voiceState === 'speaking')) return;

  const inp = document.getElementById('chatInput');
  if (!isConversation) {
    dictationActive = true;
  }

  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch (err) {
    if (isConversation) voiceConversationActive = false;
    dictationActive = false;
    setVoiceUIState('error', getMicAccessErrorMessage(err), undefined);
    return;
  }

  if ((isConversation && (!voiceConversationActive || isSending || voiceState === 'speaking')) || (!isConversation && !dictationActive)) {
    try { stream.getTracks().forEach(t => t.stop()); } catch (e) {}
    return;
  }

  const mimeType = pickRecorderMimeType();
  let recorder;
  try {
    recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
  } catch (err) {
    try { stream.getTracks().forEach(t => t.stop()); } catch (e) {}
    if (isConversation) voiceConversationActive = false;
    dictationActive = false;
    setVoiceUIState('error', 'Audio recording is unavailable: ' + err.message, undefined);
    return;
  }

  const chunks = [];
  const recState = {
    mode,
    recorder,
    stream,
    audioCtx: null,
    vadTimer: null,
    maxTimer: null,
    cancelled: false,
    manualFinish: false,
    speechDetected: false
  };
  activeRecorderState = recState;

  recorder.ondataavailable = (e) => {
    if (e.data && e.data.size > 0) chunks.push(e.data);
  };

  recorder.onerror = () => {
    stopMediaRecorder(true);
    if (isConversation) voiceConversationActive = false;
    dictationActive = false;
    setVoiceUIState('error', 'Microphone recording failed.', undefined);
  };

  recorder.onstop = async () => {
    if (activeRecorderState === recState) activeRecorderState = null;
    if (recState.vadTimer !== null) { clearInterval(recState.vadTimer); recState.vadTimer = null; }
    if (recState.maxTimer !== null) { clearTimeout(recState.maxTimer); recState.maxTimer = null; }
    if (recState.audioCtx) { try { recState.audioCtx.close(); } catch (e) {} recState.audioCtx = null; }
    try { stream.getTracks().forEach(t => t.stop()); } catch (e) {}

    if (recState.cancelled) return;
    if (isConversation && !voiceConversationActive) return;

    if (isConversation && !recState.speechDetected && !recState.manualFinish) {
      setVoiceUIState('listening', 'No speech heard — listening again...', '');
      scheduleNextVoiceTurn();
      return;
    }

    const blobType = recorder.mimeType || mimeType || 'audio/webm';
    const blob = new Blob(chunks, { type: blobType });
    if (!blob.size) {
      if (isConversation && voiceConversationActive) scheduleNextVoiceTurn();
      else {
        dictationActive = false;
        setVoiceUIState('idle', '', '');
      }
      return;
    }

    if (!isConversation) dictationActive = false;
    setVoiceUIState('processing', 'Transcribing speech...', undefined);

    try {
      const formData = new FormData();
      const ext = blobType.includes('ogg') ? 'ogg' : (blobType.includes('mp4') ? 'mp4' : 'webm');
      formData.append('audio', blob, 'voice.' + ext);
      formData.append('language', getSelectedLanguage());

      const res = await apiFetch('/api/transcribe', {
        method: 'POST',
        body: formData
      }, 30000);
      if (res.status === 401) {
        handleUnauthorized();
        return;
      }
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Transcription failed');
      }

      const spokenText = (data.text || '').trim();
      if (!spokenText) {
        if (isConversation && voiceConversationActive) {
          setVoiceUIState('listening', 'No speech detected — listening again...', '');
          scheduleNextVoiceTurn();
        } else {
          setVoiceUIState('error', 'No speech detected. Try speaking closer to your microphone.', '');
        }
        return;
      }

      if (!isConversation) {
        if (inp) {
          inp.value = dictationBaseText + spokenText;
          inp.focus();
        }
        setVoiceUIState('idle', '', spokenText);
        return;
      }

      if (!voiceConversationActive || isSending) return;
      if (inp) inp.value = spokenText;
      setVoiceUIState('processing', 'Thinking...', spokenText);
      await sendMsg(null, { fromVoice: true, overrideText: spokenText });
    } catch (err) {
      console.error('Transcription error:', err);
      if (isConversation) {
        voiceConversationActive = false;
      }
      setVoiceUIState('error', 'Voice transcription error: ' + err.message, undefined);
    }
  };

  if (isConversation) {
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (AudioCtx) {
        const audioCtx = new AudioCtx();
        if (audioCtx.state === 'suspended') {
          audioCtx.resume().catch(() => {});
        }
        const source = audioCtx.createMediaStreamSource(stream);
        const analyser = audioCtx.createAnalyser();
        analyser.fftSize = 1024;
        source.connect(analyser);
        recState.audioCtx = audioCtx;

        const dataBuf = new Uint8Array(analyser.fftSize);
        const startedAt = Date.now();
        let baselineSum = 0;
        let baselineCount = 0;
        let noiseFloor = 0.004;
        let speechFrames = 0;
        let silenceStart = null;

        recState.vadTimer = setInterval(() => {
          if (activeRecorderState !== recState || recState.cancelled) return;
          analyser.getByteTimeDomainData(dataBuf);
          let sumSq = 0;
          for (let i = 0; i < dataBuf.length; i++) {
            const norm = (dataBuf[i] - 128) / 128;
            sumSq += norm * norm;
          }
          const rms = Math.sqrt(sumSq / dataBuf.length);
          const now = Date.now();

          if (baselineCount < 3) {
            baselineSum += rms;
            baselineCount++;
            noiseFloor = baselineSum / baselineCount;
            return;
          }

          const speechThreshold = Math.min(0.035, Math.max(0.008, noiseFloor * 2.2));
          const silenceThreshold = Math.min(0.025, Math.max(0.005, noiseFloor * 1.4));

          if (rms > speechThreshold) {
            speechFrames++;
            if (speechFrames >= 1) {
              recState.speechDetected = true;
            }
            silenceStart = null;
          } else if (recState.speechDetected && rms <= silenceThreshold) {
            if (silenceStart === null) {
              silenceStart = now;
            } else if (now - silenceStart >= 1350) {
              stopMediaRecorder(false);
            }
          } else if (!recState.speechDetected && now - startedAt >= 8500) {
            stopMediaRecorder(false);
          }
        }, 80);
      }
    } catch (e) {}
  }

  recState.maxTimer = setTimeout(() => {
    if (activeRecorderState === recState) {
      recState.manualFinish = true;
      stopMediaRecorder(false);
    }
  }, isConversation ? 20000 : 25000);

  recorder.start(250);
  setVoiceUIState(
    'listening',
    isConversation ? 'Listening... speak now (auto-sends on pause)' : 'Listening... tap mic or Done to finish',
    ''
  );
}

function startDictation(){
  if (!currentUser) {
    openAuthModal('login', 'Please sign in to use voice input.');
    return;
  }
  if (voiceConversationActive) {
    endVoiceConversation();
  }
  stopSpeaking({ resumeVoice: false });
  stopRecognition();

  const inp = document.getElementById('chatInput');
  dictationBaseText = inp && inp.value.trim() ? inp.value.trim() + ' ' : '';

  if (forceAudioFallback || !SpeechRecognitionCtor) {
    startMediaRecorderCapture('dictation');
    return;
  }

  const rec = new SpeechRecognitionCtor();
  rec.lang = getSelectedLanguage();
  rec.interimResults = true;
  rec.continuous = false;
  rec.maxAlternatives = 1;

  activeRecognition = rec;
  dictationActive = true;
  setVoiceUIState('listening', 'Listening... speak now', '');

  let latestTranscript = '';

  rec.onresult = (event) => {
    let interim = '';
    let finalText = '';
    for (let i = 0; i < event.results.length; i++) {
      const part = event.results[i][0].transcript;
      if (event.results[i].isFinal) finalText += part;
      else interim += part;
    }
    latestTranscript = (finalText + interim).trim();
    if (inp) {
      inp.value = dictationBaseText + latestTranscript;
    }
    setVoiceUIState('listening', 'Listening...', latestTranscript);
  };

  rec.onerror = (event) => {
    const code = event.error;
    stopRecognition();
    if ((code === 'network' || code === 'service-not-allowed' || code === 'language-not-supported') && mediaRecorderSupported) {
      forceAudioFallback = true;
      startMediaRecorderCapture('dictation');
      return;
    }
    const msg = getSpeechErrorMessage(code);
    if (msg) {
      setVoiceUIState('error', msg, '');
    } else {
      setVoiceUIState('idle', '', '');
    }
  };

  rec.onend = () => {
    const wasDictating = dictationActive;
    activeRecognition = null;
    dictationActive = false;
    if (wasDictating) {
      setVoiceUIState('idle', '', '');
      if (inp) inp.focus();
    }
  };

  try {
    rec.start();
  } catch (err) {
    stopRecognition();
    if (mediaRecorderSupported) {
      forceAudioFallback = true;
      startMediaRecorderCapture('dictation');
    } else {
      setVoiceUIState('error', 'Could not start microphone: ' + err.message, '');
    }
  }
}

function toggleDictation(){
  if (activeRecorderState && activeRecorderState.mode === 'dictation') {
    finishActiveVoiceRecording();
    return;
  }
  if (dictationActive) {
    stopRecognition();
    setVoiceUIState('idle', '', '');
    return;
  }
  startDictation();
}

function scheduleNextVoiceTurn(){
  clearVoiceRestartTimer();
  if (!voiceConversationActive || isSending) return;
  voiceRestartTimer = setTimeout(() => {
    voiceRestartTimer = null;
    if (voiceConversationActive && !isSending && voiceState !== 'speaking') {
      listenForVoiceTurn();
    }
  }, 400);
}

function listenForVoiceTurn(){
  if (!voiceConversationActive || isSending || voiceState === 'speaking') return;

  if (forceAudioFallback || !SpeechRecognitionCtor) {
    startMediaRecorderCapture('conversation');
    return;
  }

  stopRecognition();
  voiceTurnLocked = false;

  const rec = new SpeechRecognitionCtor();
  rec.lang = getSelectedLanguage();
  rec.interimResults = true;
  rec.continuous = false;
  rec.maxAlternatives = 1;

  activeRecognition = rec;
  setVoiceUIState('listening', 'Listening... speak your message', '');

  let capturedFinal = '';
  let capturedInterim = '';

  rec.onresult = (event) => {
    let interim = '';
    let finalText = '';
    for (let i = 0; i < event.results.length; i++) {
      const part = event.results[i][0].transcript;
      if (event.results[i].isFinal) finalText += part;
      else interim += part;
    }
    capturedInterim = interim.trim();
    if (finalText.trim()) capturedFinal = finalText.trim();
    setVoiceUIState('listening', 'Listening...', capturedFinal || capturedInterim);
  };

  rec.onerror = (event) => {
    const code = event.error;
    stopRecognition();
    if (!voiceConversationActive) return;

    if ((code === 'network' || code === 'service-not-allowed' || code === 'language-not-supported') && mediaRecorderSupported) {
      forceAudioFallback = true;
      startMediaRecorderCapture('conversation');
      return;
    }
    if (code === 'not-allowed' || code === 'service-not-allowed' || code === 'audio-capture') {
      voiceConversationActive = false;
      setVoiceUIState('error', getSpeechErrorMessage(code), '');
      return;
    }
    if (code === 'no-speech') {
      setVoiceUIState('listening', 'No speech heard — listening again...', '');
      scheduleNextVoiceTurn();
      return;
    }
    if (code === 'aborted') return;

    const msg = getSpeechErrorMessage(code);
    setVoiceUIState('error', msg || 'Voice input stopped.', '');
    voiceConversationActive = false;
  };

  rec.onend = async () => {
    if (activeRecognition === rec) activeRecognition = null;
    if (!voiceConversationActive || voiceTurnLocked || isSending) return;

    const spokenText = (capturedFinal || capturedInterim).trim();
    if (!spokenText) {
      if (voiceConversationActive) scheduleNextVoiceTurn();
      return;
    }

    voiceTurnLocked = true;
    const inp = document.getElementById('chatInput');
    if (inp) inp.value = spokenText;
    setVoiceUIState('processing', 'Thinking...', spokenText);
    await sendMsg(null, { fromVoice: true, overrideText: spokenText });
  };

  try {
    rec.start();
  } catch (err) {
    stopRecognition();
    if (mediaRecorderSupported) {
      forceAudioFallback = true;
      startMediaRecorderCapture('conversation');
    } else {
      voiceConversationActive = false;
      setVoiceUIState('error', 'Could not start microphone: ' + err.message, '');
    }
  }
}

function startVoiceConversation(){
  if (!currentUser) {
    openAuthModal('login', 'Please sign in to start a voice conversation.');
    return;
  }
  if (!SpeechRecognitionCtor && !mediaRecorderSupported) {
    setVoiceUIState('error', 'Voice Conversation requires microphone recording or browser SpeechRecognition.', '');
    return;
  }
  stopRecognition();
  stopSpeaking({ resumeVoice: false });
  clearVoiceRestartTimer();

  voiceConversationActive = true;
  voiceTurnLocked = false;
  listenForVoiceTurn();
}

function endVoiceConversation(options = {}){
  voiceConversationActive = false;
  voiceTurnLocked = false;
  clearVoiceRestartTimer();
  stopRecognition();
  stopSpeaking({ resumeVoice: false });
  if (!options.keepErrorBanner) {
    setVoiceUIState('idle', '', '');
  } else {
    const finishBtn = document.getElementById('finishRecordBarBtn');
    const endBtn = document.getElementById('endVoiceBarBtn');
    const hdrBtn = document.getElementById('voiceConvHeaderBtn');
    const hdrLabel = document.getElementById('voiceConvHeaderLabel');
    const pageConvBtn = document.getElementById('voicePageConvBtn');
    const pageDoneBtn = document.getElementById('voicePageDoneBtn');
    const pageMic = document.getElementById('voicePageMicBtn');
    if (finishBtn) finishBtn.style.display = 'none';
    if (endBtn) endBtn.style.display = 'none';
    if (hdrBtn) hdrBtn.classList.remove('active');
    if (hdrLabel) hdrLabel.textContent = 'Start Voice Conversation';
    if (pageConvBtn) {
      pageConvBtn.classList.remove('active');
      pageConvBtn.textContent = 'Start Voice Conversation';
    }
    if (pageDoneBtn) pageDoneBtn.style.display = 'none';
    if (pageMic) pageMic.classList.remove('listening', 'processing', 'speaking');
  }
}

function toggleVoiceConversation(){
  if (voiceConversationActive) {
    endVoiceConversation();
  } else {
    startVoiceConversation();
  }
}

// ==================================================
// EVENT BINDING (NO INLINE HANDLERS)
// ==================================================

function bindUIEvents(){
  document.querySelectorAll('[data-page]').forEach(el => {
    el.addEventListener('click', () => showPage(el.getAttribute('data-page')));
  });

  const newChatBtn = document.getElementById('newChatBtn');
  if (newChatBtn) newChatBtn.addEventListener('click', () => createNewChat());

  const headerNewChatBtn = document.getElementById('headerNewChatBtn');
  if (headerNewChatBtn) headerNewChatBtn.addEventListener('click', () => createNewChat());

  const homeInput = document.getElementById('homeInput');
  if (homeInput) {
    homeInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') sendHomeMessage();
    });
  }

  const homeStartBtn = document.getElementById('homeStartBtn');
  if (homeStartBtn) homeStartBtn.addEventListener('click', sendHomeMessage);

  const chatInput = document.getElementById('chatInput');
  if (chatInput) {
    chatInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') sendMsg(e);
    });
  }

  const sendBtn = document.getElementById('sendBtn');
  if (sendBtn) sendBtn.addEventListener('click', (e) => sendMsg(e));

  const chatMicBtn = document.getElementById('chatMicBtn');
  if (chatMicBtn) chatMicBtn.addEventListener('click', toggleDictation);

  const voiceConvHeaderBtn = document.getElementById('voiceConvHeaderBtn');
  if (voiceConvHeaderBtn) voiceConvHeaderBtn.addEventListener('click', toggleVoiceConversation);

  const voicePageMicBtn = document.getElementById('voicePageMicBtn');
  if (voicePageMicBtn) voicePageMicBtn.addEventListener('click', toggleVoiceConversation);

  const voicePageConvBtn = document.getElementById('voicePageConvBtn');
  if (voicePageConvBtn) voicePageConvBtn.addEventListener('click', toggleVoiceConversation);

  const voicePageDoneBtn = document.getElementById('voicePageDoneBtn');
  if (voicePageDoneBtn) voicePageDoneBtn.addEventListener('click', finishActiveVoiceRecording);

  const voicePageStopSpeakBtn = document.getElementById('voicePageStopSpeakBtn');
  if (voicePageStopSpeakBtn) voicePageStopSpeakBtn.addEventListener('click', () => stopSpeaking());

  const finishRecordBarBtn = document.getElementById('finishRecordBarBtn');
  if (finishRecordBarBtn) finishRecordBarBtn.addEventListener('click', finishActiveVoiceRecording);

  const stopSpeakingBarBtn = document.getElementById('stopSpeakingBarBtn');
  if (stopSpeakingBarBtn) stopSpeakingBarBtn.addEventListener('click', () => stopSpeaking());

  const endVoiceBarBtn = document.getElementById('endVoiceBarBtn');
  if (endVoiceBarBtn) endVoiceBarBtn.addEventListener('click', () => endVoiceConversation());

  const autoSpeakBtn = document.getElementById('autoSpeakBtn');
  if (autoSpeakBtn) autoSpeakBtn.addEventListener('click', toggleAutoSpeak);

  const mobileHistoryBtn = document.getElementById('mobileHistoryBtn');
  if (mobileHistoryBtn) mobileHistoryBtn.addEventListener('click', toggleMobileHistory);

  const renameActiveBtn = document.getElementById('renameActiveBtn');
  if (renameActiveBtn) renameActiveBtn.addEventListener('click', renameActiveChat);

  const settingLanguage = document.getElementById('settingLanguage');
  if (settingLanguage) settingLanguage.addEventListener('change', saveVoiceSettings);

  const settingVoice = document.getElementById('settingVoice');
  if (settingVoice) settingVoice.addEventListener('change', saveVoiceSettings);

  const openAuthBtn = document.getElementById('openAuthBtn');
  if (openAuthBtn) openAuthBtn.addEventListener('click', () => openAuthModal('login'));

  const logoutBtn = document.getElementById('logoutBtn');
  if (logoutBtn) logoutBtn.addEventListener('click', logoutUser);

  const authCloseBtn = document.getElementById('authCloseBtn');
  if (authCloseBtn) authCloseBtn.addEventListener('click', closeAuthModal);

  const authTabLogin = document.getElementById('authTabLogin');
  if (authTabLogin) authTabLogin.addEventListener('click', () => setAuthMode('login'));

  const authTabRegister = document.getElementById('authTabRegister');
  if (authTabRegister) authTabRegister.addEventListener('click', () => setAuthMode('register'));

  const authSwitchLink = document.getElementById('authSwitchLink');
  if (authSwitchLink) {
    authSwitchLink.addEventListener('click', () => {
      setAuthMode(authMode === 'login' ? 'register' : 'login');
    });
  }

  const authForm = document.getElementById('authForm');
  if (authForm) authForm.addEventListener('submit', handleAuthSubmit);
}

document.addEventListener('DOMContentLoaded', () => {
  loadVoiceSettings();
  bindUIEvents();
  setActiveChat(null, 'New Chat');
  setAuthMode('register');
  checkSession();
});
