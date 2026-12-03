(() => {
  const core = globalThis.ForgeComputerChatgptCore;
  if (!core) throw new Error('FORGE_COMPUTER_CHATGPT_CORE_MISSING');
  // Declarative document_idle loading and exact-tab receiver recovery can race.
  // Install one listener set per document or one Send could be handled twice.
  if (globalThis.__forgeComputerChatgptContentInstalledV1 === true) return;
  globalThis.__forgeComputerChatgptContentInstalledV1 = true;
  const ASSISTANT = '[data-message-author-role="assistant"], [data-chatgpt-search-unit-key$=":assistant"], [data-content-search-unit-key$=":assistant"]';
  const USER = '[data-message-author-role="user"], [data-chatgpt-search-unit-key$=":user"], [data-content-search-unit-key$=":user"]';
  const COMPOSER = '#prompt-textarea, [data-testid="prompt-textarea"], [data-testid="composer-text-input"], textarea[name="prompt"], textarea[placeholder*="Message"], textarea[placeholder*="消息"], form [contenteditable="true"], div[role="textbox"][contenteditable="true"]';
  const SEND = 'button[data-testid="send-button"], button[aria-label*="Send"], button[aria-label*="发送"], button[data-testid*="send"]';
  const STOP = '[data-testid="stop-button"], [data-testid*="stop-button"], button[aria-label="Stop"], button[aria-label="Stop generating"], button[aria-label="停止"], button[aria-label="停止生成"]';
  // Both provider layouts expose a structural turn boundary. The newer
  // virtualized layout omits conversation-turn test ids; its state attribute
  // identifies the container, not proof that a stream is live or finished.
  const TURN = '[data-testid^="conversation-turn-"], [data-talvt-turn-state]';
  const PROVIDER_ACTIVITY_CHARS = 64 * 1024;
  const PROVIDER_FAILURE_CHARS = 250_000;
  const CHATGPT_MODEL_LOCK_CAPABILITY = 'gpt-5.6-sol-high-v1';
  const CHATGPT_MODEL_LOCK_NAME = 'GPT-5.6 Sol';
  // Post-click proof may lag the click under provider/network load. Keep it
  // below the background worker's 7s tab-message deadline and require the
  // exact committed user-turn bytes; weaker UI signals never confirm Send.
  const SEND_CONFIRM_TIMEOUT_MS = 5_000;
  const absoluteChatgptUrl = (href) => {
    try { const url = new URL(String(href ?? ''), location.href); return url.protocol === 'https:' && url.hostname === 'chatgpt.com' ? url.toString() : undefined; }
    catch { return undefined; }
  };
  const visible = (node) => Boolean(node?.getClientRects?.().length);
  /**
   * The hydrated conversation surface is the visible `main`. ChatGPT also
   * renders hidden SSR shells, and reading those into role/progress extraction
   * reports turns that the signed-in page is not actually showing.
   */
  const conversationRoot = () => {
    const mains = Array.from(document.querySelectorAll('main')).filter(visible);
    return mains.length ? mains[mains.length - 1] : document;
  };
  const discoverProjectLinks = (titles) => {
    const wanted = new Map((Array.isArray(titles) ? titles : []).map((title) => [core.normalizeText(title).toLocaleLowerCase(), core.normalizeText(title)]).filter(([key]) => key));
    const seen = new Set();
    const projects = [];
    for (const anchor of document.querySelectorAll('a[href]')) {
      const title = core.normalizeText(anchor.innerText ?? anchor.textContent);
      const matched = wanted.get(title.toLocaleLowerCase());
      const url = absoluteChatgptUrl(anchor.getAttribute('href'));
      if (!matched || !url || seen.has(`${matched}\n${url}`)) continue;
      seen.add(`${matched}\n${url}`);
      projects.push({ title: matched, url });
    }
    return projects;
  };
  const discoverConversationLinks = () => {
    const seen = new Set();
    const conversations = [];
    for (const anchor of document.querySelectorAll('a[href]')) {
      const parsed = core.parseConversation(absoluteChatgptUrl(anchor.getAttribute('href')) ?? '');
      if (!parsed || seen.has(parsed.conversationId)) continue;
      seen.add(parsed.conversationId);
      const title = core.normalizeText(anchor.innerText ?? anchor.textContent);
      conversations.push({ conversationId: parsed.conversationId, canonicalUrl: parsed.canonicalUrl, ...(title ? { title: title.slice(0, 512) } : {}) });
    }
    return conversations;
  };
  const messageText = (node) => {
    if (!node) return '';
    const semanticContent = node.querySelector?.('[data-chatgpt-selection-message-id]');
    // Message line boundaries carry the final external-orchestrator receipt. Normalizing
    // them like UI labels destroys the protocol before the owner can parse it.
    return String(semanticContent?.innerText ?? semanticContent?.textContent ?? node.innerText ?? node.textContent ?? '').trim();
  };
  const roleNodes = (selector) => {
    const seen = new Set();
    const result = [];
    for (const node of conversationRoot().querySelectorAll(selector)) {
      const semanticKey = String(node.getAttribute?.('data-chatgpt-search-unit-key') || node.getAttribute?.('data-content-search-unit-key') || '');
      const messageIds = String(node.getAttribute?.('data-chatgpt-search-message-ids') || node.getAttribute?.('data-chatgpt-selection-message-id') || '');
      if (semanticKey || messageIds) {
        const key = `${semanticKey}|${messageIds}`;
        if (seen.has(key)) continue;
        seen.add(key);
      }
      result.push(node);
    }
    return result;
  };
  const latestTurnRole = () => {
    const nodes = conversationRoot().querySelectorAll(`${USER}, ${ASSISTANT}`);
    const node = nodes.item(nodes.length - 1);
    const explicit = node?.getAttribute?.('data-message-author-role');
    if (explicit === 'user' || explicit === 'assistant') return explicit;
    const semanticKey = String(node?.getAttribute?.('data-chatgpt-search-unit-key') || node?.getAttribute?.('data-content-search-unit-key') || '');
    if (semanticKey.endsWith(':user')) return 'user';
    if (semanticKey.endsWith(':assistant')) return 'assistant';
    return undefined;
  };
  /**
   * Provider generation evidence. A visible stop/stream control is searched
   * page-wide because missing it would allow a concurrent submission, but it
   * must be *visible*: the previous query accepted hidden SSR controls, and a
   * page-global `aria-busy` also fires for unrelated profile/route loading, so
   * `aria-busy` is trusted only inside the current conversation turn.
   */
  const hasLiveGenerationSignal = () => {
    if (Array.from(document.querySelectorAll(`${STOP}, [data-is-streaming="true"]`)).some(visible)) return true;
    const turns = conversationRoot().querySelectorAll(TURN);
    const current = turns.length ? turns[turns.length - 1] : undefined;
    return Boolean(current && Array.from(current.querySelectorAll('[aria-busy="true"]')).some(visible));
  };
  // Ordinary sends remain conservative when the final visible role is user.
  // An explicitly authorized external-orchestrator recovery may disregard that *historical*
  // role only after confirming that no live stream/stop/busy signal remains.
  const isGenerating = () => hasLiveGenerationSignal() || latestTurnRole() === 'user';
  // Recovery must never terminate a provider turn. A visible Stop button is
  // treated as stale only when the last assistant message maps to the exact
  // last TURN and neither that message nor its TURN shows stream/busy evidence.
  // Missing or ambiguous DOM mapping fails closed before editor mutation.
  const recoverNoStopReadiness = () => {
    const turns = Array.from(conversationRoot().querySelectorAll(TURN));
    const currentTurn = turns.length ? turns[turns.length - 1] : undefined;
    const messages = roleNodes(`${USER}, ${ASSISTANT}`);
    const lastMessage = messages.length ? messages[messages.length - 1] : undefined;
    const role = lastMessage?.getAttribute?.('data-message-author-role');
    const semanticKey = String(lastMessage?.getAttribute?.('data-chatgpt-search-unit-key') || lastMessage?.getAttribute?.('data-content-search-unit-key') || '');
    const lastRole = role === 'assistant' || semanticKey.endsWith(':assistant') ? 'assistant'
      : role === 'user' || semanticKey.endsWith(':user') ? 'user' : undefined;
    if (!currentTurn || !lastMessage || lastMessage.closest?.(TURN) !== currentTurn) {
      return { ready: false, reason: 'provider_recovery_turn_unknown' };
    }
    const hasLiveSignal = (node) => Boolean(node && (
      node.matches?.('[data-is-streaming="true"], [aria-busy="true"]')
      || Array.from(node.querySelectorAll?.('[data-is-streaming="true"], [aria-busy="true"]') ?? []).some(visible)
    ));
    // A global Stop control also fences an incomplete turn even if the
    // provider has not attached an assistant-role message to the final TURN.
    if (hasLiveGenerationSignal() || hasLiveSignal(currentTurn) || hasLiveSignal(lastMessage)) {
      return { ready: false, reason: 'provider_recovery_turn_live' };
    }
    if (lastRole === 'assistant') return { ready: true, capability: 'recover-no-stop-prewrite-v1' };
    // A known failed stream can leave the last visible role as user forever.
    // Only a short, visible provider-owned status OUTSIDE every chat message
    // proves that the turn terminated. Unmapped turns, arbitrary message text,
    // and mere absence of Stop cannot authorize recovery.
    const interrupted = providerFailureText().split('\n').some((text) =>
      /^(?:连接已中断，正在等待完整答复|Connection interrupted, waiting for the full response|分析已暂停|Analysis paused|消息传输超时[。.!]?\s*请重试[。.!]?(?:\s*重试)?)[。.!]?$/.test(text.trim()));
    return lastRole === 'user' && interrupted
      ? { ready: true, capability: 'recover-no-stop-prewrite-v1' }
      : { ready: false, reason: 'provider_recovery_turn_unknown' };
  };
  /**
   * Live progress of the running provider turn. The last *committed* assistant
   * answer cannot change while a new turn runs, so liveness has to read the live
   * turn surface. Without it every turn that outlasts the quiet window was
   * misread as stalled and earned a duplicate provider prompt.
   */
  const providerActivityText = () => {
    const turns = conversationRoot().querySelectorAll(TURN);
    const current = turns.length ? turns[turns.length - 1] : undefined;
    return core.normalizeText(current?.innerText ?? current?.textContent).slice(-PROVIDER_ACTIVITY_CHARS);
  };
  const providerFailureText = () => {
    // The conversation-capacity banner is not always an ARIA alert.
    // Read visible, short, non-message status nodes only; ordinary conversation
    // history must never be interpreted as a current provider failure.
    const status = Array.from(document.querySelectorAll('[role="alert"], [role="status"], [aria-live="assertive"], [aria-live="polite"]'))
      .filter((node) => !node.closest(TURN) && !node.closest('[data-message-author-role]') && visible(node));
    // A navigation/history error is a live empty page, not proof that a
    // conversation was deleted or that its last provider Send failed.
    // Reuse the existing single short-banner scan; history remains excluded.
    const banners = Array.from(conversationRoot().querySelectorAll('p, span, div'))
      .filter((node) => !node.closest(TURN) && !node.closest('[data-message-author-role]'))
      .filter((node) => {
        // Most ChatGPT conversation nodes are not provider banners. Reading
        // getClientRects()/innerText for every div forces layout across a large
        // virtualized conversation and can stall an otherwise synchronous
        // snapshot long enough to trip the exact-target RPC timeout. Filter on
        // layout-free textContent first; only a tiny matching set pays the
        // visibility/layout cost below.
        const raw = String(node.textContent ?? node.innerText ?? '');
        if (raw.length > 300) return false;
        const text = core.normalizeText(raw);
        return text.length <= 250 && (
          /(?:你已达到此对话的长度上限|此对话已达到长度上限|you(?:'ve| have) reached the (?:maximum length for this conversation|conversation length limit)|this conversation has reached its maximum length)/i.test(text)
          || /^(?:无法加载此 ChatGPT 对话|Unable to load this ChatGPT conversation|Unable to load this conversation)$/i.test(text)
          || /^(?:连接已中断，正在等待完整答复|Connection interrupted, waiting for the full response|分析已暂停|Analysis paused|消息传输超时[。.!]?\s*请重试[。.!]?(?:\s*重试)?)[。.!]?$/.test(text)
        );
      })
      .filter(visible);
    return [...status, ...banners]
      .map((node) => core.normalizeText(node.textContent ?? node.innerText))
      .filter(Boolean).slice(-8).join('\n').slice(-PROVIDER_FAILURE_CHARS);
  };
  // Project pages can retain hidden SSR editors beside the live hydrated one.
  // Resolve one visible editor, preferring the active main, or fail closed:
  // a hidden editor's draft is not proof that the task-owned composer is busy.
  const composer = () => {
    const visibleEditors = Array.from(document.querySelectorAll(COMPOSER))
      .filter((node) => visible(node) && !node.closest?.('[aria-hidden="true"], [hidden], [inert]'));
    const root = conversationRoot();
    const inMain = root === document ? [] : visibleEditors.filter((node) => root.contains?.(node));
    const candidates = inMain.length ? inMain : visibleEditors;
    return candidates.length === 1 ? candidates[0] : undefined;
  };
  // Editor text is a provider payload, not a UI label: preserve its whitespace.
  const exactComposerText = (value) => String(value ?? '').replace(/\r\n?/g, '\n');
  const composerText = (editor = composer()) => {
    const blocks = editor?.isContentEditable ? Array.from(editor.children ?? []) : [];
    // ChatGPT's ProseMirror writes one P block per entered newline but
    // HTMLElement.innerText synthesizes TWO newlines between those blocks.
    // Reconstruct the actual editor payload from its direct paragraphs rather
    // than comparing synthetic layout whitespace to an immutable effect.
    const observed = blocks.length > 0 && blocks.every((block) => block.tagName === 'P')
      ? blocks.map((block) => {
        // innerText may insert a *visual* newline around auto-linked URLs or
        // inline styled descendants even inside one ProseMirror paragraph.
        // One direct <p> is one actual editor line: read its text nodes.
        const value = exactComposerText(block.textContent ?? block.innerText);
        return !value.trim() ? '' : value;
      }).join('\n')
      : editor?.value ?? editor?.innerText ?? editor?.textContent;
    const text = exactComposerText(observed);
    // Only whitespace-only *empty* editors collapse; all nonblank text,
    // including leading/trailing spaces and intentional blank lines, remains
    // byte-for-byte subject only to CRLF normalization.
    return text.trim() ? text : '';
  };
  const pageSnapshot = (options = {}) => {
    const userNodes = roleNodes(USER);
    const assistantNodes = roleNodes(ASSISTANT);
    // Reading innerText on the entire page can force layout on every poll.
    // Only collect it when a caller explicitly requests the full page.
    const editor = composer();
    return {
      url: location.href,
      title: document.title,
      latestUserText: messageText(userNodes[userNodes.length - 1]),
      latestAssistantResponse: messageText(assistantNodes[assistantNodes.length - 1]),
      ...(options.includeUserHistory === true ? {
        userMessages: userNodes.map(messageText).filter(Boolean),
        assistantMessages: assistantNodes.map(messageText).filter(Boolean),
      } : {}),
      ...(editor ? { composerText: composerText(editor) } : {}),
      composerSelectorVersion: 'visible-single-v2',
      composerReplacementContract: 'exact-backed-up-project-draft-v1',
      modelLockCapability: CHATGPT_MODEL_LOCK_CAPABILITY,
      // Read-only hydration attestation for a NEW Project bootstrap tab.
      // URL/DOM shell visibility alone cannot prove that the React model
      // picker has mounted or that the provider editor is send-ready.
      providerActivityText: providerActivityText(),
      providerFailureText: providerFailureText(),
      ...(options.includePageText === true ? { pageText: String(document.body?.innerText ?? '').slice(-500000) } : {}),
      latestTurnRole: latestTurnRole(),
      // A final user role is a Send-admission fence, not live-generation evidence.
      isGenerating: hasLiveGenerationSignal(),
    };
  };
  const modelLockWait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const modelLockPicker = () => {
    const buttons = Array.from(document.querySelectorAll('button'))
      .filter((node) => visible(node)
        && /选择 ChatGPT 模型|Select ChatGPT model/i.test(String(node.getAttribute?.('aria-label') ?? '')));
    return buttons.length === 1 ? buttons[0] : undefined;
  };
  // Match the exact model name; provider options may append a separate
  // retirement/help line. Never accept a same-line model-name suffix.
  const modelLockOptionMatches = (option) =>
    String(option?.innerText ?? option?.textContent ?? '').trim().split(/\r?\n/, 1)[0] === CHATGPT_MODEL_LOCK_NAME;
  const modelLockOptions = (menu) =>
    Array.from(menu?.querySelectorAll?.('[role="menuitemradio"]') ?? []).filter(visible);
  const modelLockHighOptions = (menu) =>
    modelLockOptions(menu).filter((option) => /^(?:High|高)$/.test(
      String(option.innerText ?? option.textContent ?? '').trim()));
  const modelLockPickerConfirmsTarget = (picker = modelLockPicker()) => {
    const label = String(picker?.innerText ?? picker?.textContent ?? '').trim();
    return Boolean(picker
      && picker.getAttribute?.('aria-expanded') !== 'true'
      && /^(?:GPT-)?5\.6(?:\s+Sol)?\s+(?:高|High)$/i.test(label));
  };
  const modelLockMenu = () => {
    const menus = Array.from(document.querySelectorAll('[role="menu"]')).filter(visible);
    const matches = menus.filter((menu) =>
      modelLockOptions(menu).some(modelLockOptionMatches)
      && (Boolean(menu.querySelector?.('[data-reasoning-slider="true"] [role="slider"]'))
        || modelLockHighOptions(menu).length === 1));
    return matches.length === 1 ? matches[0] : undefined;
  };
  const modelLockSliderValue = (slider, attribute) => {
    const raw = slider?.getAttribute?.(attribute);
    return typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN;
  };
  const closeModelLockMenu = async () => {
    const picker = modelLockPicker();
    if (!picker || picker.getAttribute?.('aria-expanded') !== 'true') return;
    const active = document.activeElement ?? document.body;
    const init = { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true, cancelable: true };
    active?.dispatchEvent?.(new KeyboardEvent('keydown', init));
    active?.dispatchEvent?.(new KeyboardEvent('keyup', init));
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await modelLockWait(80);
      const current = modelLockPicker();
      if (current && current.getAttribute?.('aria-expanded') !== 'true') return;
    }
  };
  const openModelLockMenu = async () => {
    const picker = modelLockPicker();
    if (!picker) return { ready: false, reason: 'provider_model_lock_picker_ambiguous' };
    if (picker.getAttribute?.('aria-expanded') !== 'true') {
      picker.click?.();
    }
    // The menu may mount after the picker opens (especially on background tabs).
    for (let attempt = 0; attempt < 5; attempt += 1) {
      if (modelLockMenu()) return { ready: true };
      await modelLockWait(120);
    }
    if (modelLockMenu()) return { ready: true };
    return { ready: false, reason: 'provider_model_lock_menu_unavailable' };
  };
  const ensureGpt56High = async () => {
    // The collapsed picker already supplies the same final model/reasoning
    // proof used below. Avoid reopening a provider menu whose layout may change.
    if (modelLockPickerConfirmsTarget()) {
      return {
        ready: true,
        model: CHATGPT_MODEL_LOCK_NAME,
        reasoning: 'high',
        capability: CHATGPT_MODEL_LOCK_CAPABILITY,
      };
    }
    const opened = await openModelLockMenu();
    if (!opened.ready) {
      await closeModelLockMenu();
      return opened;
    }
    try {
      let menu = modelLockMenu();
      if (!menu) return { ready: false, reason: 'provider_model_lock_menu_unavailable' };
      let options = modelLockOptions(menu).filter(modelLockOptionMatches);
      if (options.length !== 1) return { ready: false, reason: 'provider_model_lock_model_ambiguous' };
      if (options[0].getAttribute?.('aria-checked') !== 'true') {
        options[0].click?.();
        await modelLockWait(250);
        const reopened = await openModelLockMenu();
        if (!reopened.ready) return reopened;
        menu = modelLockMenu();
        if (!menu) return { ready: false, reason: 'provider_model_lock_menu_unavailable' };
        options = modelLockOptions(menu).filter(modelLockOptionMatches);
      }
      if (options.length !== 1 || options[0].getAttribute?.('aria-checked') !== 'true') {
        return { ready: false, reason: 'provider_model_lock_model_unconfirmed' };
      }
      const highChoices = modelLockHighOptions(menu);
      if (highChoices.length === 1) {
        if (highChoices[0].getAttribute?.('aria-checked') !== 'true') {
          highChoices[0].click?.();
          await modelLockWait(120);
          const reopened = await openModelLockMenu();
          if (!reopened.ready) return reopened;
        }
      } else {
        for (let attempt = 0; attempt < 3; attempt += 1) {
          menu = modelLockMenu();
          const row = menu?.querySelector?.('[data-reasoning-slider="true"]');
          const slider = row?.querySelector?.('[role="slider"]');
          if (!row || !slider) return { ready: false, reason: 'provider_model_lock_reasoning_unavailable' };
          const now = modelLockSliderValue(slider, 'aria-valuenow');
          const maximum = modelLockSliderValue(slider, 'aria-valuemax');
          // The legacy three-level control has High at index 2. A newer
          // four-level control must not silently treat Extra High as High.
          if (!Number.isInteger(now) || now < 0 || now > 2 || maximum !== 2) {
            return { ready: false, reason: 'provider_model_lock_reasoning_invalid' };
          }
          if (now === 2) break;
          row.focus?.();
          const init = { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39, which: 39, bubbles: true, cancelable: true };
          row.dispatchEvent?.(new KeyboardEvent('keydown', init));
          row.dispatchEvent?.(new KeyboardEvent('keyup', init));
          await modelLockWait(120);
        }
      }
      menu = modelLockMenu();
      const finalOption = modelLockOptions(menu).filter(modelLockOptionMatches);
      const finalHigh = modelLockHighOptions(menu);
      const finalSlider = menu?.querySelector?.('[data-reasoning-slider="true"] [role="slider"]');
      const reasoningConfirmed = finalHigh.length === 1
        ? finalHigh[0].getAttribute?.('aria-checked') === 'true'
        : modelLockSliderValue(finalSlider, 'aria-valuenow') === 2
          && modelLockSliderValue(finalSlider, 'aria-valuemax') === 2;
      if (finalOption.length !== 1 || finalOption[0].getAttribute?.('aria-checked') !== 'true' || !reasoningConfirmed) {
        return { ready: false, reason: 'provider_model_lock_final_proof_failed' };
      }
    } finally {
      await closeModelLockMenu();
    }
    const picker = modelLockPicker();
    if (!modelLockPickerConfirmsTarget(picker)) {
      return { ready: false, reason: 'provider_model_lock_picker_confirmation_failed' };
    }
    return {
      ready: true,
      model: CHATGPT_MODEL_LOCK_NAME,
      reasoning: 'high',
      capability: CHATGPT_MODEL_LOCK_CAPABILITY,
    };
  };

  let webModelLockTimer;
  let webModelLockInFlight = false;
  const enforceWebModelLock = async () => {
    if (webModelLockInFlight || hasLiveGenerationSignal()) return;
    const picker = modelLockPicker();
    if (!picker || modelLockPickerConfirmsTarget(picker)) return;
    webModelLockInFlight = true;
    try {
      await ensureGpt56High();
    } finally {
      webModelLockInFlight = false;
    }
  };
  const scheduleWebModelLock = () => {
    clearTimeout(webModelLockTimer);
    webModelLockTimer = setTimeout(() => {
      void enforceWebModelLock();
    }, 350);
  };

  const writeComposer = (node, prompt) => {
    node.focus();
    if (node instanceof HTMLTextAreaElement || node instanceof HTMLInputElement) {
      const prototype = node instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(prototype, 'value')?.set;
      if (setter) setter.call(node, prompt); else node.value = prompt;
      node.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: prompt }));
      return;
    }
    if (node.isContentEditable) {
      const selection = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(node);
      selection?.removeAllRanges();
      selection?.addRange(range);
      if (!document.execCommand('insertText', false, prompt)) {
        node.textContent = prompt;
        node.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: prompt }));
      }
      selection?.removeAllRanges();
    }
  };
  const dispatchPrompt = async (prompt, mode = 'send', expectedConversationId, prepareOnly = false, expectedProjectId) => {
    const exactConversationIsCurrent = () => expectedConversationId
      ? core.parseConversation(location.href)?.conversationId === expectedConversationId
      : expectedProjectId ? core.projectId(location.href) === expectedProjectId && !core.parseConversation(location.href)
        : true;
    if (!exactConversationIsCurrent()) return { dispatched: false, reason: 'target_identity_changed' };
    if (typeof prompt !== 'string' || !prompt.trim()) return { dispatched: false, reason: 'prompt_required' };
    // This bounded prepare-only envelope is produced by the external orchestrator
    // only after an exact local backup and operator marker.
    // It is never part of a sent effect and never authorizes another provider.
    const replacement = /^<<<FORGE_DRAFT_REPLACE_V1:([a-f0-9]{24}):([a-f0-9]{32})>>>\n/.exec(prompt);
    if (replacement && (!prepareOnly || !expectedProjectId || mode !== 'send')) {
      return { dispatched: false, reason: 'composer_replacement_mode_invalid' };
    }
    // Prepare-only exact retirement; never submits or retries the stopped task.
    const retired = /^<<<FORGE_RETIRED_DRAFT_V1:((?:fx|crpe)_[a-zA-Z0-9_-]{8,120}):([a-f0-9]{24})>>>\n/.exec(prompt);
    if (retired && (!prepareOnly || !expectedProjectId || mode !== 'send' || replacement)) {
      return { dispatched: false, reason: 'composer_replacement_mode_invalid' };
    }
    const actualPrompt = replacement ? prompt.slice(replacement[0].length)
      : retired ? prompt.slice(retired[0].length) : prompt;
    if (mode === 'recover') {
      const recovery = recoverNoStopReadiness();
      if (!recovery.ready) {
        const prewriteNoMutationProof = {
          kind: 'prewrite_no_mutation_proof', phase: 'prewrite_or_preclick',
          reason: recovery.reason, issued_at_ms: Date.now(),
          editor_touched: false, stop_clicked: false, send_clicked: false,
          loaded_capability: 'recover-no-stop-prewrite-v1',
        };
        return prepareOnly
          ? { prepared: false, reason: recovery.reason }
          : { dispatched: false, reason: recovery.reason, recoveryCapability: 'recover-no-stop-prewrite-v1', prewriteNoMutationProof };
      }
    } else if (isGenerating()) return { dispatched: false, reason: 'provider_busy' };
    const node = composer();
    if (!node) return { dispatched: false, reason: 'composer_missing' };
    // Unattended Forge effects are pinned to GPT-5.6 Sol High. If the exact
    // model/reasoning state cannot be proven, fail closed rather than silently
    // dispatching through a different provider model.
    const automaticDispatch = /^\[forge-supervisor(?:\s|\])/i.test(actualPrompt)
      || /^(?:@forge\s+)?<<<FORGE_WORKFLOW_EFFECT_V1:(?:fx|crpe)_[a-zA-Z0-9_-]{8,120}>>>/.test(actualPrompt);
    if (!prepareOnly && automaticDispatch) {
      const modelLock = await ensureGpt56High();
      if (!modelLock.ready) {
        await closeModelLockMenu();
        return { dispatched: false, reason: String(modelLock.reason ?? 'provider_model_lock_unavailable') };
      }
      if (!exactConversationIsCurrent()) return { dispatched: false, reason: 'target_identity_changed' };
    }
    // Project instructions select tools. No @forge UI mention is needed.
    const managedEffect = /^(?:@forge\s+)?<<<FORGE_WORKFLOW_EFFECT_V1:(?:fx|crpe)_[a-zA-Z0-9_-]{8,120}>>>/.test(actualPrompt);
    if (managedEffect && !expectedConversationId && !expectedProjectId) return { dispatched: false, reason: 'target_identity_unavailable' };
    // Strip only the exact legacy prefix on already-durable effects.
    const payload = managedEffect ? actualPrompt.replace(/^@forge\s+(?=<<<FORGE_WORKFLOW_EFFECT_V1:(?:fx|crpe)_[a-zA-Z0-9_-]{8,120}>>>)/, '') : actualPrompt;
    const expected = exactComposerText(payload);
    const existing = composerText();
    // A draft belongs to this exact conversation/effect, not to every Forge
    // writer in the account. Existing backup/retirement envelopes are the
    // only authority for replacing a different effect or a human draft.
    const effectPrefix = /^<<<FORGE_WORKFLOW_EFFECT_V1:((?:fx|crpe)_[a-zA-Z0-9_-]{8,120})>>>(?:\n|$)/;
    const currentEffectId = effectPrefix.exec(payload)?.[1];
    const restoredSameEffectPrefix = Boolean(managedEffect && !replacement && !retired
      && currentEffectId && effectPrefix.exec(existing)?.[1] === currentEffectId
      && expected.startsWith(existing));
    // Only the exact canonical bytes (plus ProseMirror's generated final
    // newline) are owner-attested. Historical app-mention typing artifacts are
    // indistinguishable from human edits and must never be overwritten.
    const ownedDrafts = managedEffect ? [expected, expected + '\n'] : [expected];
    if (node.querySelector('[plugin-mention-name], [app-mention-name]')) return { dispatched: false, reason: 'composer_has_app_mention' };
    const unowned = Boolean(existing && !ownedDrafts.includes(existing) && !restoredSameEffectPrefix);
    if (unowned && ((!replacement && !retired) || !managedEffect)) return { dispatched: false, reason: 'composer_not_empty' };
    if (retired && (!unowned || !existing.startsWith(`<<<FORGE_WORKFLOW_EFFECT_V1:${retired[1]}>>>`))) {
      return { dispatched: false, reason: 'composer_not_empty' };
    }
    if (unowned) {
      // Hash the *currently visible* single editor, not the page or another
      // tab. If it changed since the backup, do not touch it.
      if (!globalThis.crypto?.subtle || !globalThis.TextEncoder) return { dispatched: false, reason: 'composer_replacement_digest_unavailable' };
      const bytes = new TextEncoder().encode('preflight-composer-v1:\0' + existing);
      const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
      const prefix = Array.from(digest).map((byte) => byte.toString(16).padStart(2, '0')).join('').slice(0, 24);
      if (prefix !== (replacement ? replacement[1] : retired?.[2])) return { dispatched: false, reason: 'composer_not_empty' };
    }
    if (!exactConversationIsCurrent()) return { dispatched: false, reason: 'target_identity_changed' };
    // Hashing and model-picker hydration yield to page/user edits. Revalidate
    // the same single editor before overwriting any bytes observed above.
    if (composer() !== node || composerText(node) !== existing) return { dispatched: false, reason: 'composer_not_empty' };
    if (existing !== expected && existing !== expected + '\n') writeComposer(node, payload);
    // React may acknowledge the exact draft before it enables Send. Observe
    // this same target for at most two seconds, below the broker deadline;
    // this is read-only readiness, never another write or Send attempt.
    const ready = await new Promise((resolve) => {
      let timer;
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        observer.disconnect();
        document.removeEventListener('input', check, true);
        clearTimeout(timer);
        resolve(value);
      };
      const check = (expired = false) => {
        if (!exactConversationIsCurrent()) { finish({ reason: 'target_identity_changed' }); return; }
        // ProseMirror may expose one editor-generated final newline. Do not
        // widen matching beyond that break or tolerate another visible draft.
        if (composer() !== node) { finish({ reason: 'composer_missing' }); return; }
        const text = composerText(node);
        // ProseMirror may commit a programmatic edit after the initial event.
        // Keep observing only within the existing bounded readiness window;
        // never click Send until exact bytes are visible in this same editor.
        if (text !== expected && text !== expected + '\n') {
          if (expired) finish({ reason: 'composer_write_unconfirmed' });
          return;
        }
        if (mode === 'recover' ? !recoverNoStopReadiness().ready : isGenerating()) { finish({ reason: mode === 'recover' ? 'provider_recovery_turn_live' : 'provider_busy' }); return; }
        const buttons = Array.from(document.querySelectorAll(SEND)).filter(visible);
        const send = buttons.length === 1 ? buttons[0] : undefined;
        if (send && !send.disabled && send.getAttribute('aria-disabled') !== 'true') { finish({ send }); return; }
        if (expired === true) finish({ reason: send ? 'send_button_disabled' : 'send_button_missing' });
      };
      const observer = new MutationObserver(() => check());
      observer.observe(document.documentElement, { childList: true, subtree: true, characterData: true, attributes: true });
      document.addEventListener('input', check, true);
      timer = setTimeout(() => check(true), 2_000);
      check();
    });
    if (!ready.send) return { dispatched: false, reason: ready.reason };
    // Await resumes in a new microtask: retain the exact pre-click fences even
    // if an input/route update was queued alongside the readiness observation.
    if (!exactConversationIsCurrent()) return { dispatched: false, reason: 'target_identity_changed' };
    if (composer() !== node) return { dispatched: false, reason: 'composer_missing' };
    const text = composerText();
    if (text !== expected && text !== expected + '\n') return { dispatched: false, reason: 'composer_write_unconfirmed' };
    if (mode === 'recover' ? !recoverNoStopReadiness().ready : isGenerating()) return { dispatched: false, reason: mode === 'recover' ? 'provider_recovery_turn_live' : 'provider_busy' };
    const send = ready.send;
    if (!send.isConnected || !visible(send)) return { dispatched: false, reason: 'send_button_missing' };
    if (send.disabled || send.getAttribute('aria-disabled') === 'true') return { dispatched: false, reason: 'send_button_disabled' };
    if (prepareOnly) return { prepared: true, ...(mode === 'recover' ? { recoveryCapability: 'recover-no-stop-prewrite-v1' } : {}) };
    // Confirm the committed turn inside the content script, rather than
    // requesting delayed snapshots from the extension background worker.
    const beforeSend = roleNodes(USER).at(-1);
    // Once click starts, an exception cannot prove that the provider did not
    // receive the message. Keep post-click observation failures outcome-unknown.
    try {
      send.click();
      const confirmed = await new Promise((resolve) => {
        // Unobserved submission is unknown, never proof that Send did not run.
        let timer;
        let settled = false;
        const finish = (value) => {
          if (settled) return;
          settled = true;
          observer.disconnect();
          clearTimeout(timer);
          resolve(value);
        };
        const check = () => {
          if (expectedConversationId && !exactConversationIsCurrent()) return;
          const latest = roleNodes(USER).at(-1);
          if (latest && latest !== beforeSend
            && exactComposerText(messageText(latest)) === expected) finish(true);
        };
        const observer = new MutationObserver(check);
        observer.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
        timer = setTimeout(() => finish(false), SEND_CONFIRM_TIMEOUT_MS);
        check();
      });
      return {
        dispatched: true,
        confirmed,
        ...(mode === 'recover' ? { recoveryCapability: 'recover-no-stop-prewrite-v1' } : {}),
      };
    } catch {
      return {
        dispatched: true,
        confirmed: false,
      };
    }
  };
  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || message.type === 'forge-computer-chatgpt-scan') { notify(); sendResponse?.({ ok: true }); return false; }
    if (message.type === 'forge-computer-chatgpt-discovery-scan') {
      sendResponse({ projects: discoverProjectLinks(message.projectTitles), conversations: discoverConversationLinks(), pageUrl: location.href });
      return false;
    }
    if (message.type === 'forge-computer-chatgpt-snapshot') {
      const observed = pageSnapshot(message.options ?? {});
      sendResponse(observed);
      return false;
    }
    // Read-only exact-tab attestation for bootstrap/draft target guards.
    if (message.type === 'forge-computer-chatgpt-capabilities') {
      sendResponse({ bootstrapTargetGuard: 'project-checked-before-send-v1',
        composerReplacementContract: 'exact-backed-up-project-draft-v1',
        recoveryCapability: 'recover-no-stop-prewrite-v1',
        modelLockCapability: CHATGPT_MODEL_LOCK_CAPABILITY });
      return false;
    }
    if (message.type === 'forge-computer-chatgpt-prepare') {
      dispatchPrompt(String(message.prompt ?? ''), String(message.mode ?? 'send'), message.expectedConversationId, true, message.expectedProjectId)
        .then((result) => sendResponse(result?.prepared === true
          ? { prepared: true, ...(result.recoveryCapability ? { recoveryCapability: result.recoveryCapability } : {}) }
          : { prepared: false, reason: String(result?.reason ?? 'COMPUTER_CHATGPT_PREPARE_REJECTED') }),
          (error) => sendResponse({ prepared: false, reason: String(error?.message ?? error) }));
      return true;
    }
    if (message.type === 'forge-computer-chatgpt-dispatch') {
      dispatchPrompt(String(message.prompt ?? ''), String(message.mode ?? 'send'), message.expectedConversationId, false, message.expectedProjectId)
        .then(sendResponse, (error) => sendResponse({ dispatched: false, reason: String(error?.message ?? error) }));
      return true;
    }
    return false;
  });
  let timer;
  let contextInvalidated = false;
  const observer = new MutationObserver(notify);
  function notify() {
    if (contextInvalidated) return;
    scheduleWebModelLock();
    clearTimeout(timer);
    timer = setTimeout(() => {
      const current = core.parseConversation(location.href);
      try {
        if (!chrome.runtime?.sendMessage) {
          contextInvalidated = true;
          observer.disconnect();
          return;
        }
        chrome.runtime.sendMessage({
          type: 'forge-computer-chatgpt-page',
          ...(current ?? {}),
          pageUrl: location.href,
          // A final user role is a Send-admission fence, not live-generation evidence.
          isGenerating: hasLiveGenerationSignal(),
        }, () => void chrome.runtime.lastError);
      } catch (error) {
        if (!String(error?.message ?? error).includes('Extension context invalidated')) throw error;
        contextInvalidated = true;
        observer.disconnect();
      }
    }, 200);
  }
  observer.observe(document.documentElement, { subtree: true, childList: true, characterData: true });
  notify();
})();
