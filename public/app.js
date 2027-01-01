(function () {
  'use strict';

  const SESSION_KEY_NAME = 'reminder_access_key';
  const IDLE_LIMIT_MS = 30 * 60 * 1000; // Tự khóa sau 30 phút không thao tác

  const state = {
    accessKey: sessionStorage.getItem(SESSION_KEY_NAME) || '',
    today: '',
    items: [],
    filterStatus: 'pending',
    filterCategory: '',
    searchQuery: '',
    idleTimer: null
  };

  // DOM elements
  const lockScreen = document.getElementById('lockScreen');
  const appShell = document.getElementById('appShell');
  const unlockForm = document.getElementById('unlockForm');
  const accessKeyInput = document.getElementById('accessKeyInput');
  const toggleKeyBtn = document.getElementById('toggleKeyBtn');
  const unlockBtn = document.getElementById('unlockBtn');
  const lockError = document.getElementById('lockError');

  const todayLabel = document.getElementById('todayLabel');
  const refreshBtn = document.getElementById('refreshBtn');
  const addBtn = document.getElementById('addBtn');
  const lockBtn = document.getElementById('lockBtn');

  const statOverdue = document.getElementById('statOverdue');
  const statToday = document.getElementById('statToday');
  const statUpcoming = document.getElementById('statUpcoming');
  const statDone = document.getElementById('statDone');

  const statusTabs = document.getElementById('statusTabs');
  const categoryFilter = document.getElementById('categoryFilter');
  const searchInput = document.getElementById('searchInput');
  const reminderList = document.getElementById('reminderList');
  const emptyState = document.getElementById('emptyState');

  const modalBackdrop = document.getElementById('modalBackdrop');
  const modalTitle = document.getElementById('modalTitle');
  const reminderForm = document.getElementById('reminderForm');
  const editId = document.getElementById('editId');
  const contentInput = document.getElementById('contentInput');
  const dueDateInput = document.getElementById('dueDateInput');
  const categoryInput = document.getElementById('categoryInput');
  const noteInput = document.getElementById('noteInput');
  const closeModalBtn = document.getElementById('closeModalBtn');
  const cancelModalBtn = document.getElementById('cancelModalBtn');
  const saveBtn = document.getElementById('saveBtn');
  const toastEl = document.getElementById('toast');

  // =========================================================================
  // API & AUTH
  // =========================================================================

  async function apiGet(action) {
    const res = await fetch('/api/gas?action=' + encodeURIComponent(action), {
      method: 'GET',
      headers: { 'x-access-key': state.accessKey }
    });
    return res.json();
  }

  async function apiPost(action, data) {
    const res = await fetch('/api/gas', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-access-key': state.accessKey
      },
      body: JSON.stringify({ action: action, data: data || {} })
    });
    return res.json();
  }

  function lockApp(message) {
    state.accessKey = '';
    state.items = [];
    sessionStorage.removeItem(SESSION_KEY_NAME);
    clearTimeout(state.idleTimer);
    appShell.hidden = true;
    lockScreen.hidden = false;
    accessKeyInput.value = '';
    if (message) {
      lockError.textContent = message;
      lockError.hidden = false;
    } else {
      lockError.hidden = true;
    }
    accessKeyInput.focus();
  }

  function resetIdleTimer() {
    if (!state.accessKey) return;
    clearTimeout(state.idleTimer);
    state.idleTimer = setTimeout(function () {
      lockApp('Phiên làm việc đã tự động khóa sau 30 phút không thao tác.');
    }, IDLE_LIMIT_MS);
  }

  async function loadData() {
    refreshBtn.disabled = true;
    try {
      const res = await apiGet('getData');
      if (!res.ok) {
        if (res.locked || /không đúng|Unauthorized|Missing access key/i.test(res.error || '')) {
          lockApp(res.error);
          return;
        }
        showToast(res.error || 'Lỗi tải dữ liệu');
        return;
      }

      state.today = res.today || new Date().toISOString().slice(0, 10);
      state.items = Array.isArray(res.items) ? res.items : [];
      todayLabel.textContent = 'Hôm nay: ' + formatDateVN(state.today);
      render();
    } catch (err) {
      showToast('Không thể kết nối máy chủ: ' + err.message);
    } finally {
      refreshBtn.disabled = false;
    }
  }

  // =========================================================================
  // RENDERING
  // =========================================================================

  function render() {
    updateStats();
    updateActiveTabUI();

    const filtered = state.items.filter(function (item) {
      if (!matchesStatusFilter(item, state.filterStatus)) return false;
      if (state.filterCategory && item.category !== state.filterCategory) return false;
      if (state.searchQuery) {
        const q = state.searchQuery.toLowerCase();
        const hay = (item.id + ' ' + item.content + ' ' + item.note).toLowerCase();
        if (hay.indexOf(q) === -1) return false;
      }
      return true;
    });

    filtered.sort(function (a, b) {
      if (a.status === 'done' && b.status !== 'done') return 1;
      if (a.status !== 'done' && b.status === 'done') return -1;
      return String(a.dueDate).localeCompare(String(b.dueDate));
    });

    if (!filtered.length) {
      reminderList.innerHTML = '';
      emptyState.hidden = false;
      return;
    }

    emptyState.hidden = true;
    reminderList.innerHTML = filtered.map(renderItemHtml).join('');
  }

  function matchesStatusFilter(item, filter) {
    const isDone = item.status === 'done';
    if (filter === 'all') return true;
    if (filter === 'done') return isDone;
    if (isDone) return false;

    if (filter === 'pending') return true;
    if (filter === 'overdue') return item.dueDate < state.today;
    if (filter === 'today') return item.dueDate === state.today;
    if (filter === 'upcoming') return item.dueDate > state.today;
    return true;
  }

  function updateStats() {
    let overdue = 0;
    let today = 0;
    let upcoming = 0;
    let done = 0;

    state.items.forEach(function (item) {
      if (item.status === 'done') {
        done++;
      } else if (item.dueDate < state.today) {
        overdue++;
      } else if (item.dueDate === state.today) {
        today++;
      } else {
        upcoming++;
      }
    });

    statOverdue.textContent = overdue;
    statToday.textContent = today;
    statUpcoming.textContent = upcoming;
    statDone.textContent = done;
  }

  function updateActiveTabUI() {
    const tabs = statusTabs.querySelectorAll('.tab');
    tabs.forEach(function (btn) {
      btn.classList.toggle('active', btn.dataset.filter === state.filterStatus);
    });
  }

  function renderItemHtml(item) {
    const isDone = item.status === 'done';
    let badgeClass = 'pill-upcoming';
    let badgeText = formatDateVN(item.dueDate);

    if (isDone) {
      badgeClass = 'pill-done';
      badgeText = 'Đã xong • ' + formatDateVN(item.dueDate);
    } else if (item.dueDate < state.today) {
      const daysLate = diffDays(item.dueDate, state.today);
      badgeClass = 'pill-overdue';
      badgeText = 'Quá hạn ' + daysLate + ' ngày (' + formatDateVN(item.dueDate) + ')';
    } else if (item.dueDate === state.today) {
      badgeClass = 'pill-today';
      badgeText = 'Hôm nay (' + formatDateVN(item.dueDate) + ')';
    } else {
      const daysLeft = diffDays(state.today, item.dueDate);
      badgeText = 'Còn ' + daysLeft + ' ngày (' + formatDateVN(item.dueDate) + ')';
    }

    const sourceLabel = item.source === 'telegram' ? 'Telegram' : 'Web';
    const remindInfo = item.remindCount > 0 ? ' • Đã nhắc ' + item.remindCount + ' lần' : '';
    const noteHtml = item.note
      ? '<div class="reminder-note">Ghi chú: ' + escapeHtml(item.note) + '</div>'
      : '';

    return (
      '<article class="reminder-item ' + (isDone ? 'is-done' : '') + '" data-id="' + escapeHtml(item.id) + '">' +
        '<div class="reminder-left">' +
          '<button class="check-btn" data-action="toggle" title="' + (isDone ? 'Mở lại' : 'Đánh dấu đã xong') + '">' +
            (isDone ? '✓' : '') +
          '</button>' +
          '<div class="reminder-body">' +
            '<div class="reminder-content">' + escapeHtml(item.content) + '</div>' +
            '<div class="reminder-meta">' +
              '<span class="pill ' + badgeClass + '">' + escapeHtml(badgeText) + '</span>' +
              '<span class="pill pill-cat">' + escapeHtml(item.category) + '</span>' +
              '<span>#' + escapeHtml(item.id) + ' • ' + sourceLabel + remindInfo + '</span>' +
            '</div>' +
            noteHtml +
          '</div>' +
        '</div>' +
        '<div class="reminder-actions">' +
          '<button class="btn-icon" data-action="edit" title="Chỉnh sửa">✏️</button>' +
          '<button class="btn-icon" data-action="delete" title="Xóa">🗑</button>' +
        '</div>' +
      '</article>'
    );
  }

  // =========================================================================
  // MODAL & ACTIONS
  // =========================================================================

  function openModal(item) {
    if (item) {
      modalTitle.textContent = 'Chỉnh sửa #' + item.id;
      editId.value = item.id;
      contentInput.value = item.content;
      dueDateInput.value = item.dueDate || '';
      categoryInput.value = item.category || '';
      noteInput.value = item.note || '';
    } else {
      modalTitle.textContent = 'Thêm nhắc nhở mới';
      editId.value = '';
      contentInput.value = '';
      dueDateInput.value = '';
      categoryInput.value = '';
      noteInput.value = '';
    }
    modalBackdrop.hidden = false;
    contentInput.focus();
  }

  function closeModal() {
    modalBackdrop.hidden = true;
  }

  async function handleToggleDone(id) {
    const item = state.items.find(function (x) { return x.id === id; });
    if (!item) return;
    const nextDone = item.status !== 'done';

    const res = await apiPost('toggleDone', { id: id, done: nextDone });
    if (!res.ok) {
      showToast(res.error || 'Không thể cập nhật');
      return;
    }
    showToast(nextDone ? 'Đã đánh dấu hoàn thành!' : 'Đã mở lại nhắc nhở.');
    await loadData();
  }

  async function handleDelete(id) {
    if (!confirm('Bạn chắc chắn muốn xóa nhắc nhở #' + id + '?')) return;
    const res = await apiPost('delete', { id: id });
    if (!res.ok) {
      showToast(res.error || 'Không thể xóa');
      return;
    }
    showToast('Đã xóa nhắc nhở #' + id);
    await loadData();
  }

  // =========================================================================
  // EVENTS
  // =========================================================================

  toggleKeyBtn.addEventListener('click', function () {
    accessKeyInput.type = accessKeyInput.type === 'password' ? 'text' : 'password';
  });

  unlockForm.addEventListener('submit', async function (e) {
    e.preventDefault();
    const key = accessKeyInput.value.trim();
    if (!key) return;

    unlockBtn.disabled = true;
    lockError.hidden = true;
    state.accessKey = key;

    try {
      const res = await apiGet('verifyPin');
      if (!res.ok) {
        state.accessKey = '';
        lockError.textContent = res.error || 'Mã khóa không đúng.';
        lockError.hidden = false;
        return;
      }
      sessionStorage.setItem(SESSION_KEY_NAME, key);
      lockScreen.hidden = true;
      appShell.hidden = false;
      resetIdleTimer();
      await loadData();
    } catch (err) {
      state.accessKey = '';
      lockError.textContent = 'Lỗi kết nối: ' + err.message;
      lockError.hidden = false;
    } finally {
      unlockBtn.disabled = false;
    }
  });

  refreshBtn.addEventListener('click', loadData);
  addBtn.addEventListener('click', function () { openModal(null); });
  lockBtn.addEventListener('click', function () { lockApp(''); });
  closeModalBtn.addEventListener('click', closeModal);
  cancelModalBtn.addEventListener('click', closeModal);

  modalBackdrop.addEventListener('click', function (e) {
    if (e.target === modalBackdrop) closeModal();
  });

  reminderForm.addEventListener('submit', async function (e) {
    e.preventDefault();
    const id = editId.value.trim();
    const payload = {
      content: contentInput.value.trim(),
      dueDate: dueDateInput.value.trim(),
      category: categoryInput.value.trim(),
      note: noteInput.value.trim()
    };

    if (!payload.content) return;

    saveBtn.disabled = true;
    try {
      const res = id
        ? await apiPost('update', Object.assign({ id: id }, payload))
        : await apiPost('create', payload);

      if (!res.ok) {
        showToast(res.error || 'Lưu thất bại');
        return;
      }
      closeModal();
      showToast(id ? 'Đã cập nhật nhắc nhở!' : 'Đã thêm nhắc nhở mới!');
      await loadData();
    } finally {
      saveBtn.disabled = false;
    }
  });

  statusTabs.addEventListener('click', function (e) {
    const btn = e.target.closest('.tab');
    if (!btn) return;
    state.filterStatus = btn.dataset.filter;
    render();
  });

  document.querySelector('.stats-grid').addEventListener('click', function (e) {
    const card = e.target.closest('.stat-card');
    if (!card) return;
    state.filterStatus = card.dataset.filter;
    render();
  });

  categoryFilter.addEventListener('change', function () {
    state.filterCategory = categoryFilter.value;
    render();
  });

  searchInput.addEventListener('input', function () {
    state.searchQuery = searchInput.value.trim();
    render();
  });

  reminderList.addEventListener('click', function (e) {
    const actionBtn = e.target.closest('[data-action]');
    if (!actionBtn) return;
    const itemEl = actionBtn.closest('.reminder-item');
    if (!itemEl) return;
    const id = itemEl.dataset.id;
    const action = actionBtn.dataset.action;

    if (action === 'toggle') handleToggleDone(id);
    else if (action === 'delete') handleDelete(id);
    else if (action === 'edit') {
      const item = state.items.find(function (x) { return x.id === id; });
      if (item) openModal(item);
    }
  });

  ['click', 'keydown', 'mousemove', 'touchstart'].forEach(function (evt) {
    document.addEventListener(evt, resetIdleTimer, { passive: true });
  });

  // =========================================================================
  // HELPERS
  // =========================================================================

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatDateVN(ymd) {
    const parts = String(ymd || '').split('-');
    if (parts.length !== 3) return ymd || '';
    return parts[2] + '/' + parts[1] + '/' + parts[0];
  }

  function diffDays(ymdA, ymdB) {
    const a = new Date(ymdA + 'T00:00:00');
    const b = new Date(ymdB + 'T00:00:00');
    return Math.round((b - a) / 86400000);
  }

  let toastTimer = null;
  function showToast(msg) {
    toastEl.textContent = msg;
    toastEl.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      toastEl.hidden = true;
    }, 3000);
  }

  // Khởi động nếu đã có key trong phiên hiện tại
  if (state.accessKey) {
    lockScreen.hidden = true;
    appShell.hidden = false;
    resetIdleTimer();
    loadData();
  }
})();
