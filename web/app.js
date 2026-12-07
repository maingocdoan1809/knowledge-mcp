// Frontend controller for Knowledge MCP Web UI
const state = {
  nodes: [],
  edges: [],
  categories: [],
  settings: null,
  selectedId: null,
  activeView: 'graph'
};

const el = (id) => document.getElementById(id);

async function api(path, options = {}) {
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json' },
    ...options
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText }));
    throw new Error(err.error || res.statusText);
  }
  return res.json();
}

// Theme toggle (Midnight Violet <-> Porcelain)
function initTheme() {
  const saved = localStorage.getItem('kmcp-theme') || 'midnight-violet';
  applyTheme(saved);
  el('theme-toggle').addEventListener('click', () => {
    const current = document.documentElement.getAttribute('data-theme');
    applyTheme(current === 'midnight-violet' ? 'porcelain' : 'midnight-violet');
  });
}

function applyTheme(theme) {
  document.documentElement.setAttribute('data-theme', theme);
  localStorage.setItem('kmcp-theme', theme);
  el('theme-toggle').textContent = theme === 'midnight-violet' ? 'Switch to Light' : 'Switch to Dark';
}

// Navigation
function initNavigation() {
  document.querySelectorAll('.nav-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const view = btn.dataset.view;
      state.activeView = view;
      document.querySelectorAll('.nav-btn').forEach((b) => b.classList.toggle('is-active', b === btn));
      document.querySelectorAll('.view').forEach((v) => v.classList.toggle('is-active', v.id === `view-${view}`));
      if (view === 'graph') {
        graph.resize();
      }
    });
  });
}

// Load Data
async function refreshAll() {
  const [graphData, settings] = await Promise.all([api('/api/graph'), api('/api/settings')]);
  state.nodes = graphData.nodes;
  state.edges = graphData.edges;
  state.categories = graphData.categories;
  state.settings = settings;

  el('stat-nodes').textContent = String(state.nodes.length);
  el('stat-links').textContent = String(state.edges.length);
  el('stat-mode').textContent = settings.captureMode;

  populateCategorySelects();
  renderFiltered();
  renderCategoriesList();
  populateSettingsForm(settings);
}

function getFilteredNodes() {
  const q = el('global-search').value.trim().toLowerCase();
  const cat = el('filter-category').value;
  const imp = el('filter-importance').value;

  return state.nodes.filter((n) => {
    if (cat && n.category !== cat) return false;
    if (imp && n.importance !== imp) return false;
    if (q) {
      const hay = `${n.title} ${n.summary} ${n.content} ${(n.tags || []).join(' ')}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

function renderFiltered() {
  const filtered = getFilteredNodes();
  el('graph-empty').classList.toggle('hidden', filtered.length > 0);
  graph.setData(filtered, state.edges);
  renderExplorerTable(filtered);
}

function populateCategorySelects() {
  const filterSel = el('filter-category');
  const prevFilter = filterSel.value;
  filterSel.innerHTML = '<option value="">All Categories</option>';
  for (const c of state.categories) {
    const opt = document.createElement('option');
    opt.value = c.name;
    opt.textContent = `${c.name} (${c.count ?? 0})`;
    filterSel.appendChild(opt);
  }
  filterSel.value = prevFilter;

  const modalSel = el('kf-category');
  const prevModal = modalSel.value;
  modalSel.innerHTML = '';
  for (const c of state.categories) {
    const opt = document.createElement('option');
    opt.value = c.name;
    opt.textContent = c.name;
    modalSel.appendChild(opt);
  }
  if (prevModal) modalSel.value = prevModal;
}

function renderExplorerTable(items) {
  el('explorer-count').textContent = `${items.length} items`;
  const tbody = el('knowledge-tbody');
  tbody.innerHTML = '';

  for (const item of items) {
    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td>
        <div class="row-title" data-open="${item.id}">${escapeHtml(item.title)}</div>
        <div class="row-summary">${escapeHtml(item.summary)}</div>
      </td>
      <td><span class="badge">${escapeHtml(item.category)}</span></td>
      <td><span class="badge badge-${item.importance}">${item.importance}</span></td>
      <td class="muted">${escapeHtml(item.source_agent)}</td>
      <td class="muted tabular">${new Date(item.updated_at).toLocaleDateString()}</td>
      <td class="col-actions">
        <button class="btn btn-secondary" type="button" data-edit="${item.id}">Edit</button>
      </td>
    `;
    tbody.appendChild(tr);
  }

  tbody.querySelectorAll('[data-open]').forEach((node) => {
    node.addEventListener('click', () => openDrawer(node.dataset.open));
  });
  tbody.querySelectorAll('[data-edit]').forEach((btn) => {
    btn.addEventListener('click', () => openModalForEdit(btn.dataset.edit));
  });
}

// Detail Drawer
async function openDrawer(id) {
  state.selectedId = id;
  graph.selectedId = id;
  const { knowledge, links } = await api(`/api/knowledge/${encodeURIComponent(id)}`);

  el('drawer-badge').textContent = `${knowledge.category} • ${knowledge.importance}`;
  el('drawer-badge').className = `badge badge-${knowledge.importance}`;
  el('drawer-title').textContent = knowledge.title;
  el('drawer-summary').textContent = knowledge.summary;
  el('drawer-content').textContent = knowledge.content;
  el('drawer-meta').innerHTML = `
    <span>Source: <strong>${escapeHtml(knowledge.source_agent)}</strong></span>
    <span>Updated: ${new Date(knowledge.updated_at).toLocaleString()}</span>
  `;

  const tagsEl = el('drawer-tags');
  tagsEl.innerHTML = '';
  for (const t of knowledge.tags || []) {
    const span = document.createElement('span');
    span.className = 'chip';
    span.textContent = `#${t}`;
    tagsEl.appendChild(span);
  }

  // Links list
  const linksEl = el('drawer-links');
  linksEl.innerHTML = '';
  if (links.length === 0) {
    linksEl.innerHTML = '<div class="muted">No linked knowledge yet.</div>';
  } else {
    for (const l of links) {
      const otherId = l.source_id === id ? l.target_id : l.source_id;
      const other = state.nodes.find((n) => n.id === otherId);
      const row = document.createElement('div');
      row.className = 'link-item';
      row.innerHTML = `
        <div>
          <span class="muted">${escapeHtml(l.relation)}</span>
          <div class="link-item-title" data-jump="${otherId}">${escapeHtml(other?.title || otherId)}</div>
        </div>
        <button class="btn btn-danger" type="button" data-unlink="${l.id}">Unlink</button>
      `;
      linksEl.appendChild(row);
    }
    linksEl.querySelectorAll('[data-jump]').forEach((n) => {
      n.addEventListener('click', () => openDrawer(n.dataset.jump));
    });
    linksEl.querySelectorAll('[data-unlink]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        await api(`/api/links/${encodeURIComponent(btn.dataset.unlink)}`, { method: 'DELETE' });
        await refreshAll();
        await openDrawer(id);
      });
    });
  }

  // Link target dropdown
  const targetSel = el('link-target-select');
  targetSel.innerHTML = '';
  for (const n of state.nodes) {
    if (n.id === id) continue;
    const opt = document.createElement('option');
    opt.value = n.id;
    opt.textContent = n.title;
    targetSel.appendChild(opt);
  }

  el('detail-drawer').classList.remove('hidden');
}

function closeDrawer() {
  el('detail-drawer').classList.add('hidden');
  state.selectedId = null;
  graph.selectedId = null;
}

// Create / Edit Modal
function openModalForNew() {
  el('modal-heading').textContent = 'New Knowledge';
  el('kf-id').value = '';
  el('kf-title').value = '';
  el('kf-summary').value = '';
  el('kf-content').value = '';
  el('kf-tags').value = '';
  el('kf-importance').value = 'high';
  el('modal-backdrop').classList.remove('hidden');
}

function openModalForEdit(id) {
  const item = state.nodes.find((n) => n.id === id);
  if (!item) return;
  el('modal-heading').textContent = 'Edit Knowledge';
  el('kf-id').value = item.id;
  el('kf-title').value = item.title;
  el('kf-category').value = item.category;
  el('kf-importance').value = item.importance;
  el('kf-summary').value = item.summary;
  el('kf-content').value = item.content;
  el('kf-tags').value = (item.tags || []).join(', ');
  el('modal-backdrop').classList.remove('hidden');
}

function closeModal() {
  el('modal-backdrop').classList.add('hidden');
}

// Settings & Categories
function populateSettingsForm(s) {
  el('set-captureMode').value = s.captureMode;
  el('set-minImportance').value = s.minImportance;
  el('set-autoLinkOnSave').checked = Boolean(s.autoLinkOnSave);
  el('set-dbProvider').value = s.dbProvider;
  el('set-sqlitePath').value = s.sqlitePath || '';
  el('set-postgresUrl').value = s.postgresUrl || '';
  el('set-qdrantUrl').value = s.qdrantUrl || '';
  el('set-qdrantCollection').value = s.qdrantCollection || '';
  el('set-qdrantApiKey').value = s.qdrantApiKey || '';
  el('set-embeddingEnabled').checked = Boolean(s.embeddingEnabled);
  el('set-embeddingProvider').value = s.embeddingProvider || 'none';
  el('set-embeddingModel').value = s.embeddingModel || '';
  el('set-embeddingEndpoint').value = s.embeddingEndpoint || '';
  el('set-embeddingApiKey').value = s.embeddingApiKey || '';
  toggleSettingsVisibility();
}

function collectSettingsForm() {
  return {
    captureMode: el('set-captureMode').value,
    minImportance: el('set-minImportance').value,
    autoLinkOnSave: el('set-autoLinkOnSave').checked,
    dbProvider: el('set-dbProvider').value,
    sqlitePath: el('set-sqlitePath').value.trim(),
    postgresUrl: el('set-postgresUrl').value.trim(),
    qdrantUrl: el('set-qdrantUrl').value.trim(),
    qdrantCollection: el('set-qdrantCollection').value.trim(),
    qdrantApiKey: el('set-qdrantApiKey').value.trim(),
    embeddingEnabled: el('set-embeddingEnabled').checked,
    embeddingProvider: el('set-embeddingProvider').value,
    embeddingModel: el('set-embeddingModel').value.trim(),
    embeddingEndpoint: el('set-embeddingEndpoint').value.trim(),
    embeddingApiKey: el('set-embeddingApiKey').value.trim()
  };
}

function toggleSettingsVisibility() {
  const provider = el('set-dbProvider').value;
  el('postgres-fields').classList.toggle('hidden', provider !== 'postgres');
  el('qdrant-fields').classList.toggle('hidden', provider !== 'qdrant');
  el('embed-fields').classList.toggle('hidden', !el('set-embeddingEnabled').checked);
}

function renderCategoriesList() {
  const list = el('category-list');
  list.innerHTML = '';
  for (const c of state.categories) {
    const chip = document.createElement('span');
    chip.className = 'chip';
    chip.innerHTML = `
      <span>${escapeHtml(c.name)} (${c.count ?? 0})</span>
      <button type="button" title="Delete category" data-del-cat="${c.id}">×</button>
    `;
    list.appendChild(chip);
  }
  list.querySelectorAll('[data-del-cat]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await api(`/api/categories/${encodeURIComponent(btn.dataset.delCat)}`, { method: 'DELETE' });
      await refreshAll();
    });
  });
}

function showBanner(targetEl, ok, msg) {
  targetEl.textContent = msg;
  targetEl.className = `status-banner ${ok ? 'is-ok' : 'is-err'}`;
  targetEl.classList.remove('hidden');
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// Init
let graph;
window.addEventListener('DOMContentLoaded', async () => {
  initTheme();
  initNavigation();

  graph = new window.NeuralKnowledgeGraph(el('knowledge-canvas'), (node) => openDrawer(node.id));

  el('graph-zoom-in').addEventListener('click', () => graph.zoomBy(1.2));
  el('graph-zoom-out').addEventListener('click', () => graph.zoomBy(0.8));
  el('graph-reset').addEventListener('click', () => graph.resetView());

  el('global-search').addEventListener('input', renderFiltered);
  el('filter-category').addEventListener('change', renderFiltered);
  el('filter-importance').addEventListener('change', renderFiltered);

  el('btn-new-knowledge').addEventListener('click', openModalForNew);
  el('modal-close').addEventListener('click', closeModal);
  el('modal-cancel').addEventListener('click', closeModal);

  el('drawer-close').addEventListener('click', closeDrawer);
  el('drawer-edit').addEventListener('click', () => {
    if (state.selectedId) openModalForEdit(state.selectedId);
  });
  el('drawer-delete').addEventListener('click', async () => {
    if (!state.selectedId) return;
    await api(`/api/knowledge/${encodeURIComponent(state.selectedId)}`, { method: 'DELETE' });
    closeDrawer();
    await refreshAll();
  });

  el('add-link-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!state.selectedId || !el('link-target-select').value) return;
    await api('/api/links', {
      method: 'POST',
      body: JSON.stringify({
        source_id: state.selectedId,
        target_id: el('link-target-select').value,
        relation: el('link-relation-select').value
      })
    });
    await refreshAll();
    await openDrawer(state.selectedId);
  });

  el('knowledge-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const id = el('kf-id').value;
    const payload = {
      title: el('kf-title').value,
      category: el('kf-category').value,
      importance: el('kf-importance').value,
      summary: el('kf-summary').value,
      content: el('kf-content').value,
      tags: el('kf-tags')
        .value.split(',')
        .map((t) => t.trim())
        .filter(Boolean)
    };
    if (id) {
      await api(`/api/knowledge/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: JSON.stringify(payload)
      });
    } else {
      await api('/api/knowledge', {
        method: 'POST',
        body: JSON.stringify({ ...payload, source_agent: 'manual' })
      });
    }
    closeModal();
    await refreshAll();
    if (id && state.selectedId === id) {
      await openDrawer(id);
    }
  });

  el('set-dbProvider').addEventListener('change', toggleSettingsVisibility);
  el('set-embeddingEnabled').addEventListener('change', toggleSettingsVisibility);

  el('settings-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const updated = await api('/api/settings', {
      method: 'PUT',
      body: JSON.stringify(collectSettingsForm())
    });
    state.settings = updated;
    el('stat-mode').textContent = updated.captureMode;
    showBanner(el('db-test-status'), true, 'Settings saved.');
  });

  el('btn-test-db').addEventListener('click', async () => {
    const res = await api('/api/settings/test-db', {
      method: 'POST',
      body: JSON.stringify(collectSettingsForm())
    });
    showBanner(el('db-test-status'), res.ok, res.message);
  });

  el('btn-test-embed').addEventListener('click', async () => {
    const res = await api('/api/settings/test-embed', {
      method: 'POST',
      body: JSON.stringify(collectSettingsForm())
    });
    showBanner(el('embed-test-status'), res.ok, res.message);
  });

  el('category-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const name = el('new-cat-name').value.trim();
    if (!name) return;
    await api('/api/categories', { method: 'POST', body: JSON.stringify({ name }) });
    el('new-cat-name').value = '';
    await refreshAll();
  });

  await refreshAll();
});
