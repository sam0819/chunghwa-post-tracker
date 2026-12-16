/**
 * 中華郵政國內包裹查詢網站 — 核心前端邏輯
 * 底層查詢串接 AfterShip 中華郵政國內物流（chunghwa-post-demestic），
 * 支援單筆與多筆合併查詢（單次公開頁面上限 20 筆，超過自動分組）。
 */

(() => {
  'use strict';

  // 常數設定
  const AFTERSHIP_BASE_URL = 'https://www.aftership.com/track';
  const COURIER_SLUG = 'chunghwa-post-demestic';
  const AFTERSHIP_MAX_PER_QUERY = 20;
  const STORAGE_KEY = 'chunghwa_post_tracker_items_v1';

  const SAMPLE_SINGLE = '01144690700078 中華郵政國內範例';
  const SAMPLE_MULTI = [
    '01144690700078 示範掛號信件',
    '01144690700079 範例包裹 A',
    '90123456789012, 王小明訂單',
  ].join('\n');

  // 狀態顯示文字與循環順序
  const STATUS_LABELS = {
    transit: '運送中',
    pending: '待查／備忘',
    delivered: '已簽收',
  };
  const STATUS_CYCLE = ['transit', 'delivered', 'pending'];

  // 應用程式狀態
  const state = {
    items: [],
    selected: new Set(),
    activeFilter: 'all',
    searchQuery: '',
    editingTrackingNumber: null,
    toastTimer: null,
  };

  // DOM 節點參照
  const el = {
    queryForm: document.getElementById('query-form'),
    trackingInput: document.getElementById('tracking-input'),
    trackingHint: document.getElementById('tracking-hint'),
    detectedPill: document.getElementById('detected-pill'),
    detectedCount: document.getElementById('detected-count'),

    fillSingleSampleBtn: document.getElementById('fill-single-sample-btn'),
    fillMultiSampleBtn: document.getElementById('fill-multi-sample-btn'),
    clearInputDot: document.getElementById('clear-input-dot'),
    clearInputBtn: document.getElementById('clear-input-btn'),

    trackSubmitBtn: document.getElementById('track-submit-btn'),
    trackSubmitLabel: document.getElementById('track-submit-label'),
    saveOnlyBtn: document.getElementById('save-only-btn'),
    copyShareBtn: document.getElementById('copy-share-btn'),

    chunkBar: document.getElementById('chunk-bar'),
    chunkLinks: document.getElementById('chunk-links'),

    previewBar: document.getElementById('preview-bar'),
    previewBadge: document.getElementById('preview-badge'),
    previewUrl: document.getElementById('preview-url'),
    previewOpenLink: document.getElementById('preview-open-link'),

    totalCountBadge: document.getElementById('total-count-badge'),
    filterSearch: document.getElementById('filter-search'),
    filterChips: Array.from(document.querySelectorAll('.chip[data-filter]')),
    exportCsvBtn: document.getElementById('export-csv-btn'),
    clearAllBtn: document.getElementById('clear-all-btn'),

    batchSelectBar: document.getElementById('batch-select-bar'),
    selectAllCheckbox: document.getElementById('select-all-checkbox'),
    batchTrackSelectedBtn: document.getElementById('batch-track-selected-btn'),
    batchDeleteSelectedBtn: document.getElementById('batch-delete-selected-btn'),

    trackingList: document.getElementById('tracking-list'),
    emptyState: document.getElementById('empty-state'),

    editDialog: document.getElementById('edit-dialog'),
    editForm: document.getElementById('edit-form'),
    editTrackingDisplay: document.getElementById('edit-tracking-display'),
    editNoteInput: document.getElementById('edit-note-input'),
    editStatusSelect: document.getElementById('edit-status-select'),
    editCloseBtn: document.getElementById('edit-close-btn'),
    editCancelBtn: document.getElementById('edit-cancel-btn'),

    toast: document.getElementById('toast'),
  };

  /**
   * 清理單一郵件編號：移除空白、連字號與非英數字元並轉大寫
   */
  function normalizeTrackingNumber(raw) {
    return String(raw || '')
      .trim()
      .replace(/[\s\-_#－　]+/g, '')
      .replace(/[^A-Za-z0-9]/g, '')
      .toUpperCase();
  }

  /**
   * 判斷一段字串是否看起來像合法的郵件單號（6~32 碼英數且至少含 5 個數字）
   */
  function looksLikeTrackingToken(token) {
    const cleaned = normalizeTrackingNumber(token);
    if (cleaned.length < 6 || cleaned.length > 32) return false;
    const digitCount = (cleaned.match(/\d/g) || []).length;
    return digitCount >= 5;
  }

  /**
   * 解析使用者輸入（同時相容單筆、多行、逗號／分號分隔與「單號 備註」格式）
   */
  function parseTrackingInput(text) {
    const lines = String(text || '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);

    const parsedMap = new Map();

    const addEntry = (rawNum, note = '') => {
      const num = normalizeTrackingNumber(rawNum);
      if (num.length < 6 || num.length > 32) return;
      const cleanNote = String(note || '').trim().slice(0, 60);
      if (!parsedMap.has(num)) {
        parsedMap.set(num, { trackingNumber: num, note: cleanNote });
      } else if (cleanNote && !parsedMap.get(num).note) {
        parsedMap.get(num).note = cleanNote;
      }
    };

    for (const line of lines) {
      // 情況 1：整行以逗號／頓號／分號分隔多筆純單號
      const sepParts = line.split(/[,，、;；]+/).map((s) => s.trim()).filter(Boolean);
      if (sepParts.length > 1 && sepParts.every((part) => /^[A-Za-z0-9\-_#\s]{6,32}$/.test(part) && looksLikeTrackingToken(part))) {
        for (const part of sepParts) {
          addEntry(part);
        }
        continue;
      }

      // 情況 2：整行以空白分隔多筆純單號（例如：01144690700078 01144690700079）
      const spaceParts = line.split(/\s+/).filter(Boolean);
      if (spaceParts.length > 1 && spaceParts.every((part) => /^[A-Za-z0-9\-_#]{6,32}$/.test(part) && looksLikeTrackingToken(part))) {
        for (const part of spaceParts) {
          addEntry(part);
        }
        continue;
      }

      // 情況 3：單行「單號 + 選填備註」（以空白、Tab 或逗號分隔）
      const match = line.match(/^([A-Za-z0-9\-_#]{6,32})(?:[\s,，\t]+(.*))?$/);
      if (match && looksLikeTrackingToken(match[1])) {
        addEntry(match[1], match[2] || '');
      }
    }

    return Array.from(parsedMap.values());
  }

  /**
   * 組合 AfterShip 單筆或多筆合併查詢網址
   * 實測支援格式：https://www.aftership.com/track?t=單號1,單號2&c=chunghwa-post-demestic
   */
  function buildAfterShipUrl(trackingNumbers) {
    const list = Array.isArray(trackingNumbers) ? trackingNumbers : [trackingNumbers];
    const encodedList = list
      .map((num) => normalizeTrackingNumber(num))
      .filter(Boolean)
      .map((num) => encodeURIComponent(num))
      .join(',');
    return `${AFTERSHIP_BASE_URL}?t=${encodedList}&c=${encodeURIComponent(COURIER_SLUG)}`;
  }

  /**
   * 將單號陣列依 AfterShip 公開頁面單次上限（20 筆）切分群組
   */
  function chunkArray(list, size = AFTERSHIP_MAX_PER_QUERY) {
    const chunks = [];
    for (let i = 0; i < list.length; i += size) {
      chunks.push(list.slice(i, i + size));
    }
    return chunks;
  }

  /**
   * 組合本站分享連結（支援單筆或多筆 ?t=單號1,單號2）
   */
  function buildShareUrl(entries) {
    const url = new URL(window.location.href);
    url.search = '';
    url.hash = '';
    const numbers = entries.map((e) => e.trackingNumber).join(',');
    url.searchParams.set('t', numbers);
    if (entries.length === 1 && entries[0].note) {
      url.searchParams.set('note', entries[0].note);
    }
    return url.toString();
  }

  /**
   * 讀取本機儲存的追蹤清單
   */
  function loadItems() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      return parsed
        .filter((item) => item && typeof item.trackingNumber === 'string' && item.trackingNumber.length >= 6)
        .map((item) => ({
          trackingNumber: normalizeTrackingNumber(item.trackingNumber),
          note: typeof item.note === 'string' ? item.note.slice(0, 60) : '',
          status: STATUS_LABELS[item.status] ? item.status : 'transit',
          createdAt: Number(item.createdAt) || Date.now(),
          lastCheckedAt: Number(item.lastCheckedAt) || null,
        }));
    } catch {
      return [];
    }
  }

  /**
   * 寫入本機儲存空間
   */
  function saveItems() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state.items));
    } catch {
      showToast('無法寫入瀏覽器本機儲存空間，紀錄僅保留於此次頁面');
    }
  }

  /**
   * 批次新增或更新追蹤紀錄（維持輸入順序置於清單最上方）
   */
  function upsertEntries(entries, { defaultStatus = 'transit', markChecked = false } = {}) {
    const now = Date.now();
    for (let i = entries.length - 1; i >= 0; i--) {
      const { trackingNumber, note = '' } = entries[i];
      const existingIndex = state.items.findIndex((item) => item.trackingNumber === trackingNumber);

      if (existingIndex !== -1) {
        const existing = state.items[existingIndex];
        const updated = {
          ...existing,
          note: note.trim() ? note.trim() : existing.note,
          status: markChecked && existing.status === 'pending' ? 'transit' : existing.status,
          lastCheckedAt: markChecked ? now : existing.lastCheckedAt,
        };
        state.items.splice(existingIndex, 1);
        state.items.unshift(updated);
      } else {
        state.items.unshift({
          trackingNumber,
          note: note.trim(),
          status: defaultStatus,
          createdAt: now,
          lastCheckedAt: markChecked ? now : null,
        });
      }
    }

    saveItems();
    renderList();
  }

  /**
   * 標記一批單號的最後查詢時間
   */
  function markNumbersChecked(numbers) {
    const now = Date.now();
    const targetSet = new Set(numbers);
    let changed = false;

    for (const item of state.items) {
      if (targetSet.has(item.trackingNumber)) {
        item.lastCheckedAt = now;
        if (item.status === 'pending') {
          item.status = 'transit';
        }
        changed = true;
      }
    }

    if (changed) {
      saveItems();
      renderList();
    }
  }

  /**
   * 取得目前符合搜尋與狀態篩選的清單項目
   */
  function getFilteredItems() {
    const keyword = state.searchQuery.trim().toLowerCase();
    return state.items.filter((item) => {
      const matchStatus = state.activeFilter === 'all' || item.status === state.activeFilter;
      const matchKeyword =
        !keyword ||
        item.trackingNumber.toLowerCase().includes(keyword) ||
        item.note.toLowerCase().includes(keyword);
      return matchStatus && matchKeyword;
    });
  }

  /**
   * 格式化時間顯示
   */
  function formatTime(timestamp) {
    if (!timestamp) return '尚未查詢';
    const d = new Date(timestamp);
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  /**
   * 顯示短暫通知吐司
   */
  function showToast(message) {
    clearTimeout(state.toastTimer);
    el.toast.textContent = message;
    el.toast.hidden = false;
    state.toastTimer = setTimeout(() => {
      el.toast.hidden = true;
    }, 2800);
  }

  /**
   * 複製文字至剪貼簿
   */
  async function copyToClipboard(text, successMsg) {
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
      } else {
        const temp = document.createElement('textarea');
        temp.value = text;
        temp.style.position = 'fixed';
        temp.style.opacity = '0';
        document.body.appendChild(temp);
        temp.select();
        document.execCommand('copy');
        document.body.removeChild(temp);
      }
      showToast(successMsg);
    } catch {
      showToast('複製失敗，請手動選取文字複製');
    }
  }

  /**
   * 更新輸入框偵測結果、按鈕文字、分組列與 AfterShip 連結預覽
   */
  function updateInputPreview() {
    const raw = el.trackingInput.value;
    const entries = parseTrackingInput(raw);
    const count = entries.length;

    el.clearInputDot.hidden = raw.length === 0;
    el.clearInputBtn.hidden = raw.length === 0;

    if (!raw.trim()) {
      el.detectedPill.hidden = true;
      el.chunkBar.hidden = true;
      el.previewBar.hidden = true;
      el.trackSubmitLabel.textContent = '立即查詢進度';
      el.trackingHint.classList.remove('is-error');
      el.trackingHint.innerHTML = '會自動過濾空白、連字號與重複單號；按 <code>Ctrl + Enter</code> 可快速送出查詢。';
      return;
    }

    if (count === 0) {
      el.detectedPill.hidden = true;
      el.chunkBar.hidden = true;
      el.previewBar.hidden = true;
      el.trackSubmitLabel.textContent = '立即查詢進度';
      el.trackingHint.classList.add('is-error');
      el.trackingHint.textContent = '尚未偵測到有效的郵件編號（請確認至少輸入 6 碼以上的郵件號碼）。';
      return;
    }

    // 顯示已偵測筆數
    el.detectedPill.hidden = false;
    el.detectedCount.textContent = String(count);
    el.detectedPill.classList.toggle('is-warning', count > AFTERSHIP_MAX_PER_QUERY);
    el.trackingHint.classList.remove('is-error');

    const numbers = entries.map((e) => e.trackingNumber);
    const firstBatch = numbers.slice(0, AFTERSHIP_MAX_PER_QUERY);
    const targetUrl = buildAfterShipUrl(firstBatch);

    if (count === 1) {
      const len = firstBatch[0].length;
      const isStandard = len === 14 || len === 20;
      el.trackingHint.textContent = isStandard
        ? `格式正確（${len} 碼中華郵政常見格式），點擊下方即可查詢。`
        : `已辨識 1 筆（${len} 碼，中華郵政國內多為 14 碼或 20 碼，仍可直接查詢）。`;
      el.trackSubmitLabel.textContent = '立即查詢進度';
      el.previewBadge.textContent = 'AfterShip 查詢目標';
    } else if (count <= AFTERSHIP_MAX_PER_QUERY) {
      el.trackingHint.textContent = `已辨識 ${count} 筆不重複郵件編號，將一次開啟於同一個 AfterShip 頁面查詢。`;
      el.trackSubmitLabel.textContent = `一次查詢這 ${count} 筆進度`;
      el.previewBadge.textContent = `AfterShip 合併查詢（${count} 筆）`;
    } else {
      el.trackingHint.textContent = `共偵測到 ${count} 筆，將先查詢前 ${AFTERSHIP_MAX_PER_QUERY} 筆，其餘請點擊下方自動分組按鈕開啟。`;
      el.trackSubmitLabel.textContent = `先查詢前 ${AFTERSHIP_MAX_PER_QUERY} 筆進度`;
      el.previewBadge.textContent = `AfterShip 合併查詢（第 1～${AFTERSHIP_MAX_PER_QUERY} 筆）`;
    }

    // 預覽列
    el.previewUrl.textContent = targetUrl;
    el.previewOpenLink.href = targetUrl;
    el.previewBar.hidden = false;

    // 超過 20 筆時渲染自動分組按鈕
    if (count > AFTERSHIP_MAX_PER_QUERY) {
      const chunks = chunkArray(numbers, AFTERSHIP_MAX_PER_QUERY);
      el.chunkLinks.textContent = '';
      chunks.forEach((group, idx) => {
        const start = idx * AFTERSHIP_MAX_PER_QUERY + 1;
        const end = start + group.length - 1;
        const link = document.createElement('a');
        link.className = 'btn btn-sm btn-secondary';
        link.href = buildAfterShipUrl(group);
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.textContent = `第 ${start}～${end} 筆 ↗`;
        link.addEventListener('click', () => {
          upsertEntries(entries, { defaultStatus: 'pending', markChecked: false });
          markNumbersChecked(group);
        });
        el.chunkLinks.appendChild(link);
      });
      el.chunkBar.hidden = false;
    } else {
      el.chunkBar.hidden = true;
    }
  }

  /**
   * 更新追蹤清單上方的批次勾選工具列狀態
   */
  function updateBatchSelectBar(filteredItems) {
    if (filteredItems.length === 0) {
      el.batchSelectBar.hidden = true;
      return;
    }

    el.batchSelectBar.hidden = false;

    const visibleSelected = filteredItems.filter((item) => state.selected.has(item.trackingNumber));
    const selectedCount = state.selected.size;

    el.selectAllCheckbox.checked = visibleSelected.length === filteredItems.length && filteredItems.length > 0;
    el.selectAllCheckbox.indeterminate = visibleSelected.length > 0 && visibleSelected.length < filteredItems.length;

    if (selectedCount > 0) {
      el.batchDeleteSelectedBtn.hidden = false;
      el.batchDeleteSelectedBtn.textContent = `刪除已選 (${selectedCount})`;
      if (selectedCount > AFTERSHIP_MAX_PER_QUERY) {
        el.batchTrackSelectedBtn.textContent = `一次查詢前 ${AFTERSHIP_MAX_PER_QUERY} 筆（已選 ${selectedCount}）↗`;
      } else {
        el.batchTrackSelectedBtn.textContent = `一次查詢已選 (${selectedCount}) ↗`;
      }
    } else {
      el.batchDeleteSelectedBtn.hidden = true;
      const queryCount = Math.min(filteredItems.length, AFTERSHIP_MAX_PER_QUERY);
      el.batchTrackSelectedBtn.textContent =
        filteredItems.length > AFTERSHIP_MAX_PER_QUERY
          ? `一次查詢前 ${queryCount} 筆 ↗`
          : `一次查詢目前清單 (${queryCount}) ↗`;
    }
  }

  /**
   * 渲染追蹤清單（純 DOM API 建構，防止 XSS）
   */
  function renderList() {
    // 清理已不存在於清單中的勾選狀態
    const existingSet = new Set(state.items.map((i) => i.trackingNumber));
    for (const num of Array.from(state.selected)) {
      if (!existingSet.has(num)) {
        state.selected.delete(num);
      }
    }

    const filtered = getFilteredItems();

    el.totalCountBadge.textContent = `${state.items.length} 筆`;
    el.exportCsvBtn.disabled = state.items.length === 0;
    el.clearAllBtn.disabled = state.items.length === 0;
    updateBatchSelectBar(filtered);

    el.trackingList.textContent = '';

    if (filtered.length === 0) {
      el.emptyState.hidden = false;
      const titleNode = el.emptyState.querySelector('.empty-title');
      const descNode = el.emptyState.querySelector('.empty-desc');
      if (state.items.length > 0) {
        titleNode.textContent = '找不到符合條件的包裹';
        descNode.textContent = '請調整上方的搜尋關鍵字或狀態篩選條件。';
      } else {
        titleNode.textContent = '目前沒有追蹤紀錄';
        descNode.textContent = '在上方輸入一筆或多筆中華郵政國內掛號／包裹號碼，即可一次查詢並保存在本機清單中。';
      }
      return;
    }

    el.emptyState.hidden = true;
    const fragment = document.createDocumentFragment();

    for (const item of filtered) {
      const isSelected = state.selected.has(item.trackingNumber);

      const card = document.createElement('article');
      card.className = isSelected ? 'track-item is-selected' : 'track-item';

      const leftDiv = document.createElement('div');
      leftDiv.className = 'track-left';

      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.className = 'track-checkbox';
      checkbox.checked = isSelected;
      checkbox.setAttribute('aria-label', `勾選郵件編號 ${item.trackingNumber}`);
      checkbox.addEventListener('change', () => {
        if (checkbox.checked) {
          state.selected.add(item.trackingNumber);
        } else {
          state.selected.delete(item.trackingNumber);
        }
        card.classList.toggle('is-selected', checkbox.checked);
        updateBatchSelectBar(getFilteredItems());
      });

      const mainDiv = document.createElement('div');
      mainDiv.className = 'track-main';

      const headerRow = document.createElement('div');
      headerRow.className = 'track-header-row';

      const numSpan = document.createElement('span');
      numSpan.className = 'track-number';
      numSpan.textContent = item.trackingNumber;

      const statusBtn = document.createElement('button');
      statusBtn.type = 'button';
      statusBtn.className = 'status-tag';
      statusBtn.dataset.status = item.status;
      statusBtn.title = '點擊切換狀態';
      statusBtn.textContent = STATUS_LABELS[item.status] || STATUS_LABELS.transit;
      statusBtn.addEventListener('click', () => cycleItemStatus(item.trackingNumber));

      headerRow.appendChild(numSpan);
      headerRow.appendChild(statusBtn);

      const subRow = document.createElement('div');
      subRow.className = 'track-sub-row';

      if (item.note) {
        const noteSpan = document.createElement('span');
        noteSpan.className = 'track-note';
        noteSpan.textContent = item.note;
        subRow.appendChild(noteSpan);
      }

      const timeSpan = document.createElement('span');
      timeSpan.className = 'track-time';
      timeSpan.textContent = item.lastCheckedAt
        ? `上次查詢：${formatTime(item.lastCheckedAt)}`
        : `加入時間：${formatTime(item.createdAt)}`;
      subRow.appendChild(timeSpan);

      mainDiv.appendChild(headerRow);
      mainDiv.appendChild(subRow);

      leftDiv.appendChild(checkbox);
      leftDiv.appendChild(mainDiv);

      // 右側操作按鈕
      const actionsDiv = document.createElement('div');
      actionsDiv.className = 'track-actions';

      const trackLink = document.createElement('a');
      trackLink.className = 'btn btn-sm btn-primary';
      trackLink.href = buildAfterShipUrl(item.trackingNumber);
      trackLink.target = '_blank';
      trackLink.rel = 'noopener noreferrer';
      trackLink.textContent = '查進度 ↗';
      trackLink.addEventListener('click', () => {
        markNumbersChecked([item.trackingNumber]);
      });

      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'btn btn-sm btn-ghost';
      copyBtn.textContent = '複製單號';
      copyBtn.addEventListener('click', () => {
        copyToClipboard(item.trackingNumber, `已複製單號 ${item.trackingNumber}`);
      });

      const editBtn = document.createElement('button');
      editBtn.type = 'button';
      editBtn.className = 'btn btn-sm btn-ghost';
      editBtn.textContent = '編輯';
      editBtn.addEventListener('click', () => openEditDialog(item.trackingNumber));

      const deleteBtn = document.createElement('button');
      deleteBtn.type = 'button';
      deleteBtn.className = 'btn btn-sm btn-danger-ghost';
      deleteBtn.textContent = '刪除';
      deleteBtn.addEventListener('click', () => deleteItem(item.trackingNumber));

      actionsDiv.appendChild(trackLink);
      actionsDiv.appendChild(copyBtn);
      actionsDiv.appendChild(editBtn);
      actionsDiv.appendChild(deleteBtn);

      card.appendChild(leftDiv);
      card.appendChild(actionsDiv);
      fragment.appendChild(card);
    }

    el.trackingList.appendChild(fragment);
  }

  /**
   * 快速循環切換單筆項目的管理狀態
   */
  function cycleItemStatus(trackingNumber) {
    const target = state.items.find((item) => item.trackingNumber === trackingNumber);
    if (!target) return;
    const idx = STATUS_CYCLE.indexOf(target.status);
    target.status = STATUS_CYCLE[(idx + 1) % STATUS_CYCLE.length];
    saveItems();
    renderList();
    showToast(`已將 ${trackingNumber} 標記為「${STATUS_LABELS[target.status]}」`);
  }

  /**
   * 刪除單筆紀錄
   */
  function deleteItem(trackingNumber) {
    state.items = state.items.filter((item) => item.trackingNumber !== trackingNumber);
    state.selected.delete(trackingNumber);
    saveItems();
    renderList();
    showToast(`已移除 ${trackingNumber}`);
  }

  /**
   * 開啟編輯對話框
   */
  function openEditDialog(trackingNumber) {
    const target = state.items.find((item) => item.trackingNumber === trackingNumber);
    if (!target) return;

    state.editingTrackingNumber = trackingNumber;
    el.editTrackingDisplay.value = target.trackingNumber;
    el.editNoteInput.value = target.note;
    el.editStatusSelect.value = target.status;

    if (typeof el.editDialog.showModal === 'function') {
      el.editDialog.showModal();
    } else {
      el.editDialog.setAttribute('open', '');
    }
    el.editNoteInput.focus();
  }

  /**
   * 關閉編輯對話框
   */
  function closeEditDialog() {
    state.editingTrackingNumber = null;
    if (typeof el.editDialog.close === 'function') {
      el.editDialog.close();
    } else {
      el.editDialog.removeAttribute('open');
    }
  }

  /**
   * 開啟 AfterShip 查詢頁面並顯示友善提示
   */
  function openAfterShipBatch(numbers) {
    const limited = numbers.slice(0, AFTERSHIP_MAX_PER_QUERY);
    const targetUrl = buildAfterShipUrl(limited);
    const opened = window.open(targetUrl, '_blank', 'noopener,noreferrer');

    if (!opened) {
      showToast('瀏覽器封鎖了新分頁，請點擊預覽列的「新分頁開啟 ↗」');
      return false;
    }

    if (numbers.length > AFTERSHIP_MAX_PER_QUERY) {
      showToast(`已開啟前 ${AFTERSHIP_MAX_PER_QUERY} 筆（其餘請用分組按鈕查詢）`);
    } else if (limited.length === 1) {
      showToast(`已開啟 ${limited[0]} 的 AfterShip 查詢頁面`);
    } else {
      showToast(`已一次開啟 ${limited.length} 筆包裹的 AfterShip 查詢頁面`);
    }
    return true;
  }

  /**
   * 匯出 CSV 檔案（含 UTF-8 BOM 與單號前導零保護）
   */
  function exportCsv() {
    if (state.items.length === 0) {
      showToast('目前沒有可匯出的紀錄');
      return;
    }

    const escapeCsv = (val) => `"${String(val ?? '').replace(/"/g, '""')}"`;
    const headers = ['郵件號碼', '備註', '管理狀態', '加入時間', '上次查詢時間', 'AfterShip 查詢連結'];
    const rows = state.items.map((item) => [
      `="${item.trackingNumber}"`,
      escapeCsv(item.note),
      escapeCsv(STATUS_LABELS[item.status] || item.status),
      escapeCsv(formatTime(item.createdAt)),
      escapeCsv(formatTime(item.lastCheckedAt)),
      escapeCsv(buildAfterShipUrl(item.trackingNumber)),
    ]);

    const csvContent = '\uFEFF' + [headers.map(escapeCsv).join(','), ...rows.map((r) => r.join(','))].join('\r\n');
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);

    const now = new Date();
    const dateStamp = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`;
    const link = document.createElement('a');
    link.href = url;
    link.download = `中華郵政包裹清單_${dateStamp}.csv`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);

    showToast(`已匯出 ${state.items.length} 筆包裹清單`);
  }

  /**
   * 檢查網址是否帶有預填參數（支援單筆 ?t=單號 或多筆 ?t=單號1,單號2）
   */
  function applyUrlParams() {
    const params = new URLSearchParams(window.location.search);
    const rawTracking = params.get('t') || params.get('tracking');
    const rawNote = params.get('note') || '';

    if (!rawTracking) return;

    const rawList = rawTracking
      .split(/[,，\s]+/)
      .map((s) => normalizeTrackingNumber(s))
      .filter((s) => looksLikeTrackingToken(s));

    const uniqueNumbers = Array.from(new Set(rawList));
    if (uniqueNumbers.length === 0) return;

    if (uniqueNumbers.length === 1 && rawNote) {
      el.trackingInput.value = `${uniqueNumbers[0]} ${rawNote.slice(0, 60)}`;
    } else {
      el.trackingInput.value = uniqueNumbers.join('\n');
    }

    const entries = parseTrackingInput(el.trackingInput.value);
    updateInputPreview();
    upsertEntries(entries, { defaultStatus: 'pending', markChecked: false });

    showToast(
      entries.length === 1
        ? `已從網址帶入單號 ${entries[0].trackingNumber}`
        : `已從網址一次帶入 ${entries.length} 筆單號，點擊「一次查詢」即可查看`
    );
  }

  /**
   * 綁定所有事件監聽器
   */
  function bindEvents() {
    el.trackingInput.addEventListener('input', updateInputPreview);

    // 支援 Ctrl+Enter / Cmd+Enter 快速送出查詢
    el.trackingInput.addEventListener('keydown', (event) => {
      if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
        event.preventDefault();
        el.queryForm.requestSubmit();
      }
    });

    el.fillSingleSampleBtn.addEventListener('click', () => {
      el.trackingInput.value = SAMPLE_SINGLE;
      updateInputPreview();
      el.trackingInput.focus();
    });

    el.fillMultiSampleBtn.addEventListener('click', () => {
      el.trackingInput.value = SAMPLE_MULTI;
      updateInputPreview();
      el.trackingInput.focus();
    });

    el.clearInputBtn.addEventListener('click', () => {
      el.trackingInput.value = '';
      updateInputPreview();
      el.trackingInput.focus();
    });

    // 主查詢送出：儲存清單並一次開啟 AfterShip（最多 20 筆合併）
    el.queryForm.addEventListener('submit', (event) => {
      event.preventDefault();
      const entries = parseTrackingInput(el.trackingInput.value);

      if (entries.length === 0) {
        el.trackingHint.classList.add('is-error');
        el.trackingHint.textContent = '請至少輸入一筆有效的中華郵政郵件編號。';
        el.trackingInput.focus();
        return;
      }

      const numbers = entries.map((e) => e.trackingNumber);
      const firstBatch = numbers.slice(0, AFTERSHIP_MAX_PER_QUERY);

      upsertEntries(entries, { defaultStatus: 'pending', markChecked: false });
      markNumbersChecked(firstBatch);
      openAfterShipBatch(numbers);
    });

    // 僅加入清單不開啟網頁
    el.saveOnlyBtn.addEventListener('click', () => {
      const entries = parseTrackingInput(el.trackingInput.value);
      if (entries.length === 0) {
        el.trackingHint.classList.add('is-error');
        el.trackingHint.textContent = '請至少輸入一筆有效的中華郵政郵件編號。';
        el.trackingInput.focus();
        return;
      }

      upsertEntries(entries, { defaultStatus: 'pending', markChecked: false });
      el.trackingInput.value = '';
      updateInputPreview();
      showToast(`已將 ${entries.length} 筆包裹加入追蹤清單`);
    });

    // 複製查詢分享連結（支援多筆）
    el.copyShareBtn.addEventListener('click', () => {
      const entries = parseTrackingInput(el.trackingInput.value);
      if (entries.length === 0) {
        el.trackingHint.classList.add('is-error');
        el.trackingHint.textContent = '請先輸入至少一筆郵件編號再複製連結。';
        el.trackingInput.focus();
        return;
      }
      const shareUrl = buildShareUrl(entries);
      copyToClipboard(
        shareUrl,
        entries.length === 1 ? '已複製單筆查詢分享連結' : `已複製 ${entries.length} 筆合併查詢分享連結`
      );
    });

    // 點擊預覽列開啟時同步紀錄查詢時間
    el.previewOpenLink.addEventListener('click', () => {
      const entries = parseTrackingInput(el.trackingInput.value);
      if (entries.length > 0) {
        upsertEntries(entries, { defaultStatus: 'pending', markChecked: false });
        markNumbersChecked(entries.slice(0, AFTERSHIP_MAX_PER_QUERY).map((e) => e.trackingNumber));
      }
    });

    // 搜尋與狀態篩選
    el.filterSearch.addEventListener('input', (event) => {
      state.searchQuery = event.target.value;
      renderList();
    });

    for (const chip of el.filterChips) {
      chip.addEventListener('click', () => {
        state.activeFilter = chip.dataset.filter;
        for (const c of el.filterChips) {
          c.classList.toggle('is-active', c === chip);
        }
        renderList();
      });
    }

    // 清單全選／取消全選
    el.selectAllCheckbox.addEventListener('change', () => {
      const filtered = getFilteredItems();
      if (el.selectAllCheckbox.checked) {
        for (const item of filtered) {
          state.selected.add(item.trackingNumber);
        }
      } else {
        for (const item of filtered) {
          state.selected.delete(item.trackingNumber);
        }
      }
      renderList();
    });

    // 清單一鍵批次查詢（已勾選優先，未勾選則查詢目前顯示清單）
    el.batchTrackSelectedBtn.addEventListener('click', () => {
      const filtered = getFilteredItems();
      const targetNumbers =
        state.selected.size > 0
          ? state.items.filter((i) => state.selected.has(i.trackingNumber)).map((i) => i.trackingNumber)
          : filtered.map((i) => i.trackingNumber);

      if (targetNumbers.length === 0) {
        showToast('目前清單沒有可查詢的包裹');
        return;
      }

      const firstBatch = targetNumbers.slice(0, AFTERSHIP_MAX_PER_QUERY);
      markNumbersChecked(firstBatch);
      openAfterShipBatch(targetNumbers);
    });

    // 批次刪除已選
    el.batchDeleteSelectedBtn.addEventListener('click', () => {
      const count = state.selected.size;
      if (count === 0) return;
      const confirmed = window.confirm(`確定要刪除已勾選的 ${count} 筆追蹤紀錄嗎？`);
      if (!confirmed) return;

      state.items = state.items.filter((item) => !state.selected.has(item.trackingNumber));
      state.selected.clear();
      saveItems();
      renderList();
      showToast(`已刪除 ${count} 筆紀錄`);
    });

    // 匯出與清空全部
    el.exportCsvBtn.addEventListener('click', exportCsv);

    el.clearAllBtn.addEventListener('click', () => {
      if (state.items.length === 0) return;
      const confirmed = window.confirm(`確定要清除全部 ${state.items.length} 筆追蹤紀錄嗎？此動作無法復原。`);
      if (!confirmed) return;
      state.items = [];
      state.selected.clear();
      saveItems();
      renderList();
      showToast('已清空所有追蹤紀錄');
    });

    // 編輯對話框事件
    el.editCloseBtn.addEventListener('click', closeEditDialog);
    el.editCancelBtn.addEventListener('click', closeEditDialog);

    el.editForm.addEventListener('submit', (event) => {
      event.preventDefault();
      const target = state.items.find((item) => item.trackingNumber === state.editingTrackingNumber);
      if (target) {
        target.note = el.editNoteInput.value.trim().slice(0, 60);
        target.status = el.editStatusSelect.value;
        saveItems();
        renderList();
        showToast(`已更新 ${target.trackingNumber}`);
      }
      closeEditDialog();
    });
  }

  /**
   * 初始化應用程式
   */
  function init() {
    state.items = loadItems();
    bindEvents();
    applyUrlParams();
    updateInputPreview();
    renderList();
  }

  init();
})();
