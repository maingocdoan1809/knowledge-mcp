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

// Theme toggle (Midnight Violet <-> Porcelain, honoring system preference)
function initTheme() {
  const prefersLight = window.matchMedia?.('(prefers-color-scheme: light)').matches;
  const saved = localStorage.getItem('kmcp-theme') || (prefersLight ? 'porcelain' : 'midnight-violet');
  applyTheme(saved);
  el('theme-toggle').addEventListener('click', () => {
    const current = document.documentElement.getAttribute('data-theme');
    applyTheme(current === 'midnight-violet' ? 'porcelain' : 'midnight-violet');
  });
}

function showToast(message) {
  const toast = el('toast');
  toast.textContent = message;
  toast.classList.remove('hidden');
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => toast.classList.add('hidden'), 2600);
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
      document.querySelectorAll('.nav-btn').forEach((b) => {
        const active = b === btn;
        b.classList.toggle('is-active', active);
        if (active) b.setAttribute('aria-current', 'page');
        else b.removeAttribute('aria-current');
      });
      document.querySelectorAll('.view').forEach((v) => v.classList.toggle('is-active', v.id === `view-${view}`));
      if (view === 'graph') {
        graph.resize();
      } else if (view === 'mcp') {
        refreshMcpStatusAndLogs();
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
  populateProjectSelects();
  renderFiltered();
  renderCategoriesList();
  populateSettingsForm(settings);
}

function getFilteredNodes() {
  const q = el('global-search').value.trim().toLowerCase();
  const proj = el('filter-project').value;
  const cat = el('filter-category').value;
  const imp = el('filter-importance').value;

  return state.nodes.filter((n) => {
    if (proj && (n.project || 'general') !== proj) return false;
    if (cat && n.category !== cat) return false;
    if (imp && n.importance !== imp) return false;
    if (q) {
      const hay = `${n.title} ${n.summary} ${n.content} ${n.project || ''} ${(n.tags || []).join(' ')}`.toLowerCase();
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

const IMPORTANCE_LABELS = {
  critical: 'Critical',
  high: 'High',
  medium: 'Medium',
  low: 'Low'
};

const RELATION_LABELS = {
  relates_to: 'Relates To',
  builds_on: 'Builds On',
  part_of: 'Part Of',
  supersedes: 'Supersedes',
  contradicts: 'Contradicts'
};

const AGENT_LABELS = {
  antigravity: 'Antigravity',
  claude: 'Claude',
  codex: 'Codex',
  copilot: 'Copilot',
  manual: 'Manual'
};

function categoryDisplayName(name) {
  const found = state.categories.find((c) => c.name === name);
  if (found?.display_name) return found.display_name;
  return String(name || '')
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

function populateCategorySelects() {
  const filterSel = el('filter-category');
  const prevFilter = filterSel.value;
  filterSel.innerHTML = '<option value="">All Categories</option>';
  for (const c of state.categories) {
    const opt = document.createElement('option');
    opt.value = c.name;
    opt.textContent = `${c.display_name || categoryDisplayName(c.name)} (${c.count ?? 0})`;
    filterSel.appendChild(opt);
  }
  filterSel.value = prevFilter;
}

function populateProjectSelects() {
  const counts = new Map();
  for (const n of state.nodes) {
    const p = n.project || 'general';
    counts.set(p, (counts.get(p) ?? 0) + 1);
  }
  const projects = Array.from(counts.keys()).sort();

  const filterSel = el('filter-project');
  const prev = filterSel.value;
  filterSel.innerHTML = '<option value="">All Projects</option>';
  for (const p of projects) {
    const opt = document.createElement('option');
    opt.value = p;
    opt.textContent = `${p} (${counts.get(p)})`;
    filterSel.appendChild(opt);
  }
  filterSel.value = prev;

  const dl = el('project-datalist');
  if (dl) {
    dl.innerHTML = '';
    for (const p of projects) {
      const opt = document.createElement('option');
      opt.value = p;
      dl.appendChild(opt);
    }
  }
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
      <td class="muted">${escapeHtml(item.project || 'general')}</td>
      <td>${escapeHtml(categoryDisplayName(item.category))}</td>
      <td><span class="badge badge-${item.importance}"><i class="dot dot-${item.importance}" aria-hidden="true"></i>${IMPORTANCE_LABELS[item.importance] || item.importance}</span></td>
      <td class="muted">${escapeHtml(AGENT_LABELS[item.source_agent] || item.source_agent)}</td>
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

  el('drawer-badge').textContent = `${categoryDisplayName(knowledge.category)} • ${IMPORTANCE_LABELS[knowledge.importance] || knowledge.importance}`;
  el('drawer-badge').className = `badge badge-${knowledge.importance}`;
  el('drawer-title').textContent = knowledge.title;
  el('drawer-summary').textContent = knowledge.summary;
  el('drawer-content').textContent = knowledge.content;
  el('drawer-meta').innerHTML = `
    <span>Project: <strong>${escapeHtml(knowledge.project || 'general')}</strong></span>
    <span>Source: <strong>${escapeHtml(AGENT_LABELS[knowledge.source_agent] || knowledge.source_agent)}</strong></span>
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
          <span class="muted">${escapeHtml(RELATION_LABELS[l.relation] || l.relation)}</span>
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
  const defaultCat = state.categories[0];
  el('modal-heading').textContent = 'New Knowledge';
  el('kf-id').value = '';
  el('kf-title').value = '';
  el('kf-category-value').value = defaultCat?.name || 'architecture';
  el('kf-category-input').value = defaultCat?.display_name || 'Architecture';
  el('kf-project').value = el('filter-project').value || 'general';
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
  el('kf-category-value').value = item.category;
  el('kf-category-input').value = categoryDisplayName(item.category);
  el('kf-project').value = item.project || 'general';
  el('kf-importance').value = item.importance;
  el('kf-summary').value = item.summary;
  el('kf-content').value = item.content;
  el('kf-tags').value = (item.tags || []).join(', ');
  el('modal-backdrop').classList.remove('hidden');
}

function closeModal() {
  el('modal-backdrop').classList.add('hidden');
  el('kf-category-dropdown').classList.add('hidden');
}

// Odoo-style Many2one Category Picker & Quick-Edit Modal
function renderCategoryDropdown(queryText = '', showAll = false) {
  const dropdown = el('kf-category-dropdown');
  const q = showAll ? '' : queryText.trim().toLowerCase();
  const currentKey = el('kf-category-value').value;
  const matches = state.categories.filter((c) => {
    if (!q) return true;
    const disp = (c.display_name || categoryDisplayName(c.name)).toLowerCase();
    return disp.includes(q) || c.name.includes(q) || (c.description || '').toLowerCase().includes(q);
  });
  const exactExists = state.categories.some(
    (c) => (c.display_name || '').toLowerCase() === q || c.name === q
  );

  dropdown.innerHTML = '';
  for (const c of matches) {
    const disp = c.display_name || categoryDisplayName(c.name);
    const row = document.createElement('div');
    row.className = 'm2o-item';
    if (c.name === currentKey) row.classList.add('is-selected');
    row.innerHTML = `
      <div class="m2o-item-main">
        <span>${escapeHtml(disp)} <span class="muted">(${c.count ?? 0})</span></span>
        ${c.description ? `<span class="m2o-item-desc">${escapeHtml(c.description)}</span>` : ''}
      </div>
      <button type="button" class="m2o-action-btn" style="position:static" title="Quick edit" data-m2o-edit="${c.id}">✎</button>
    `;
    row.addEventListener('mousedown', (e) => {
      if (e.target.closest('[data-m2o-edit]')) return;
      e.preventDefault();
      el('kf-category-value').value = c.name;
      el('kf-category-input').value = disp;
      dropdown.classList.add('hidden');
    });
    row.querySelector('[data-m2o-edit]').addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      dropdown.classList.add('hidden');
      openCategoryModal(c);
    });
    dropdown.appendChild(row);
  }

  const typedRaw = queryText.trim();
  if (!showAll && typedRaw && !exactExists) {
    const quickCreate = document.createElement('div');
    quickCreate.className = 'm2o-item m2o-create';
    quickCreate.textContent = `+ Create "${typedRaw}"`;
    quickCreate.addEventListener('mousedown', async (e) => {
      e.preventDefault();
      const created = await api('/api/categories', {
        method: 'POST',
        body: JSON.stringify({ name: typedRaw, display_name: typedRaw })
      });
      await refreshAll();
      el('kf-category-value').value = created.name;
      el('kf-category-input').value = created.display_name || typedRaw;
      dropdown.classList.add('hidden');
    });
    dropdown.appendChild(quickCreate);

    const createAndEdit = document.createElement('div');
    createAndEdit.className = 'm2o-item m2o-create';
    createAndEdit.textContent = `Create & Edit "${typedRaw}"...`;
    createAndEdit.addEventListener('mousedown', (e) => {
      e.preventDefault();
      dropdown.classList.add('hidden');
      openCategoryModal({ id: '', name: typedRaw, display_name: typedRaw, description: '', color_token: 'accent' });
    });
    dropdown.appendChild(createAndEdit);
  }

  dropdown.classList.toggle('hidden', dropdown.children.length === 0);
}

function openCategoryModal(cat) {
  el('cat-modal-heading').textContent = cat?.id ? 'Quick Edit Category' : 'Create Category';
  el('ce-id').value = cat?.id || '';
  el('ce-display-name').value = cat?.display_name || (cat?.name ? categoryDisplayName(cat.name) : '');
  el('ce-description').value = cat?.description || '';
  el('ce-color').value = cat?.color_token || 'accent';
  el('cat-modal-backdrop').classList.remove('hidden');
}

function closeCategoryModal() {
  el('cat-modal-backdrop').classList.add('hidden');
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
      <span style="cursor:pointer" title="${escapeHtml(c.description || 'Click to quick edit')}" data-edit-cat="${c.id}">${escapeHtml(c.display_name || categoryDisplayName(c.name))} (${c.count ?? 0})</span>
      <button type="button" title="Delete category" data-del-cat="${c.id}">×</button>
    `;
    list.appendChild(chip);
  }
  list.querySelectorAll('[data-edit-cat]').forEach((span) => {
    span.addEventListener('click', () => {
      const cat = state.categories.find((c) => c.id === span.dataset.editCat);
      if (cat) openCategoryModal(cat);
    });
  });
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
  el('filter-project').addEventListener('change', renderFiltered);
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
    if (!window.confirm('Delete this knowledge node permanently?')) return;
    await api(`/api/knowledge/${encodeURIComponent(state.selectedId)}`, { method: 'DELETE' });
    closeDrawer();
    await refreshAll();
    showToast('Knowledge deleted');
  });

  window.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (!el('cat-modal-backdrop').classList.contains('hidden')) {
      closeCategoryModal();
    } else if (!el('modal-backdrop').classList.contains('hidden')) {
      closeModal();
    } else if (!el('detail-drawer').classList.contains('hidden')) {
      closeDrawer();
    }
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

  const catInput = el('kf-category-input');
  catInput.addEventListener('focus', () => renderCategoryDropdown(catInput.value, true));
  catInput.addEventListener('input', () => renderCategoryDropdown(catInput.value, false));
  catInput.addEventListener('blur', () => {
    setTimeout(() => el('kf-category-dropdown').classList.add('hidden'), 150);
  });

  el('kf-category-edit').addEventListener('click', () => {
    const currentKey = el('kf-category-value').value;
    const typed = catInput.value.trim();
    const existing =
      state.categories.find((c) => c.name === currentKey) ||
      state.categories.find((c) => (c.display_name || '').toLowerCase() === typed.toLowerCase());
    openCategoryModal(existing || { id: '', name: typed, display_name: typed, description: '', color_token: 'accent' });
  });

  el('cat-modal-close').addEventListener('click', closeCategoryModal);
  el('cat-modal-cancel').addEventListener('click', closeCategoryModal);
  el('cat-edit-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const catId = el('ce-id').value;
    const displayName = el('ce-display-name').value.trim();
    const payload = {
      name: displayName,
      display_name: displayName,
      description: el('ce-description').value.trim(),
      color_token: el('ce-color').value
    };
    const saved = catId
      ? await api(`/api/categories/${encodeURIComponent(catId)}`, {
          method: 'PATCH',
          body: JSON.stringify(payload)
        })
      : await api('/api/categories', {
          method: 'POST',
          body: JSON.stringify(payload)
        });
    closeCategoryModal();
    await refreshAll();
    if (saved?.name) {
      el('kf-category-value').value = saved.name;
      el('kf-category-input').value = saved.display_name || categoryDisplayName(saved.name);
    }
  });

  el('knowledge-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const id = el('kf-id').value;
    const typedDisp = el('kf-category-input').value.trim();
    const matched = state.categories.find(
      (c) =>
        c.name === el('kf-category-value').value &&
        (c.display_name || '').toLowerCase() === typedDisp.toLowerCase()
    ) || state.categories.find((c) => (c.display_name || '').toLowerCase() === typedDisp.toLowerCase());
    const payload = {
      title: el('kf-title').value,
      category: matched ? matched.name : typedDisp || 'architecture',
      project: el('kf-project').value.trim() || 'general',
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
    showToast(id ? 'Knowledge updated' : 'Knowledge saved');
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

  el('btn-migrate-db').addEventListener('click', async () => {
    const form = collectSettingsForm();
    if (!window.confirm(`Migrate all existing categories, knowledge, and links into ${form.dbProvider}?`)) return;
    try {
      const res = await api('/api/settings/migrate-db', {
        method: 'POST',
        body: JSON.stringify(form)
      });
      showBanner(el('db-test-status'), res.ok, res.message);
      showToast('Database migration completed');
    } catch (err) {
      showBanner(el('db-test-status'), false, err.message);
    }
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

  el('btn-mcp-refresh').addEventListener('click', refreshMcpStatusAndLogs);
  el('btn-mcp-selftest').addEventListener('click', async () => {
    const res = await api('/api/mcp/self-test', { method: 'POST' });
    showBanner(el('mcp-selftest-banner'), res.ok, res.message);
    await refreshMcpStatusAndLogs();
  });
  el('btn-clear-logs').addEventListener('click', async () => {
    if (!window.confirm('Clear all MCP & Hook logs?')) return;
    await api('/api/mcp/logs', { method: 'DELETE' });
    await refreshMcpStatusAndLogs();
    showToast('MCP logs cleared');
  });

  connectWebSocket();

  await refreshAll();
  await refreshMcpStatusAndLogs();
});

function connectWebSocket() {
  const badge = el('ws-status-badge');
  const setBadge = (ok, label) => {
    if (!badge) return;
    badge.innerHTML = `<i class="dot ${ok ? 'dot-ok' : 'dot-ask'}" aria-hidden="true"></i>${label}`;
  };

  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const ws = new WebSocket(`${proto}//${location.host}/ws`);

  ws.addEventListener('open', () => setBadge(true, 'Live (WebSocket)'));
  ws.addEventListener('message', async (ev) => {
    try {
      const msg = JSON.parse(ev.data);
      if (msg.type === 'sync') {
        await refreshAll();
        await refreshMcpStatusAndLogs();
      }
    } catch {
      // ignore
    }
  });
  ws.addEventListener('close', () => {
    setBadge(false, 'Reconnecting...');
    setTimeout(connectWebSocket, 1500);
  });
  ws.addEventListener('error', () => {
    ws.close();
  });
}

async function refreshMcpStatusAndLogs() {
  try {
    const [status, logs] = await Promise.all([api('/api/mcp/status'), api('/api/mcp/logs?limit=100')]);
    el('mcp-db-summary').textContent = `Provider: ${status.dbProvider} • Mode: ${status.captureMode} (min: ${status.minImportance}) • Entry: ${status.mcpEntry}`;

    const boolBadge = (ok, yes = 'Installed', no = 'Missing') =>
      `<span class="badge"><i class="dot ${ok ? 'dot-ok' : 'dot-err'}" aria-hidden="true"></i>${ok ? yes : no}</span>`;

    const c = status.clients || {};
    el('mcp-status-grid').innerHTML = `
      <div class="status-card">
        <div class="status-card-title"><span>MCP Server Build</span>${boolBadge(status.mcpBuilt, 'Ready', 'Not Built')}</div>
        <div class="status-kv"><span>Database</span><strong>${escapeHtml(status.dbProvider)}</strong></div>
        <div class="status-kv"><span>Vector Embed</span><strong>${status.embeddingEnabled ? 'Enabled' : 'FTS5 Only'}</strong></div>
      </div>
      <div class="status-card">
        <div class="status-card-title"><span>Antigravity</span>${boolBadge(c.antigravity?.mcp && c.antigravity?.hook, 'Active', 'Partial')}</div>
        <div class="status-kv"><span>MCP Config</span><span>${c.antigravity?.mcp ? 'OK' : 'Missing'}</span></div>
        <div class="status-kv"><span>Stop Hook</span><span>${c.antigravity?.hook ? 'OK' : 'Missing'}</span></div>
        <div class="status-kv"><span>Skill</span><span>${c.antigravity?.skill ? 'OK' : 'Missing'}</span></div>
      </div>
      <div class="status-card">
        <div class="status-card-title"><span>Claude Code</span>${boolBadge(c.claude?.mcp && c.claude?.hook, 'Active', 'Partial')}</div>
        <div class="status-kv"><span>MCP Config</span><span>${c.claude?.mcp ? 'OK' : 'Missing'}</span></div>
        <div class="status-kv"><span>Stop Hook</span><span>${c.claude?.hook ? 'OK' : 'Missing'}</span></div>
        <div class="status-kv"><span>Skill</span><span>${c.claude?.skill ? 'OK' : 'Missing'}</span></div>
      </div>
      <div class="status-card">
        <div class="status-card-title"><span>Codex</span>${boolBadge(c.codex?.mcp, 'Active', 'Missing')}</div>
        <div class="status-kv"><span>MCP Config</span><span>${c.codex?.mcp ? 'OK' : 'Missing'}</span></div>
        <div class="status-kv"><span>Skill</span><span>${c.codex?.skill ? 'OK' : 'Missing'}</span></div>
      </div>
      <div class="status-card">
        <div class="status-card-title"><span>Copilot</span>${boolBadge(c.copilot?.mcp, 'Active', 'Missing')}</div>
        <div class="status-kv"><span>MCP Config</span><span>${c.copilot?.mcp ? 'OK' : 'Missing'}</span></div>
        <div class="status-kv"><span>Skill</span><span>${c.copilot?.skill ? 'OK' : 'Missing'}</span></div>
      </div>
    `;

    const tbody = el('mcp-logs-tbody');
    tbody.innerHTML = '';
    if (!logs.length) {
      tbody.innerHTML = '<tr><td colspan="6" class="muted">No MCP or Hook activity logged yet. Click "Run MCP Self-Test" or run a session with Claude/Codex/Copilot.</td></tr>';
      return;
    }
    for (const l of logs) {
      const dotCls =
        l.status === 'error'
          ? 'dot-err'
          : l.status === 'ask'
            ? 'dot-ask'
            : l.status === 'auto'
              ? 'dot-auto'
              : l.status === 'skip'
                ? 'dot-skip'
                : 'dot-ok';
      const tr = document.createElement('tr');
      tr.innerHTML = `
        <td class="muted tabular">${new Date(l.timestamp).toLocaleTimeString()}</td>
        <td>${escapeHtml(l.source)} / ${escapeHtml(l.agent)}</td>
        <td><strong>${escapeHtml(l.tool_name)}</strong></td>
        <td><span class="badge"><i class="dot ${dotCls}" aria-hidden="true"></i>${escapeHtml(l.status)}</span></td>
        <td>${escapeHtml(l.summary)}</td>
        <td class="col-actions muted tabular">${l.duration_ms} ms</td>
      `;
      tbody.appendChild(tr);
    }
  } catch (err) {
    console.error('Failed to refresh MCP status/logs:', err);
  }
}
