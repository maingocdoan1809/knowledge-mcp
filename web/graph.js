// Neural-Network Style Interactive Canvas Knowledge Graph
class NeuralKnowledgeGraph {
  constructor(canvas, onSelectNode) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.onSelectNode = onSelectNode;

    this.nodes = [];
    this.edges = [];
    this.nodeMap = new Map();

    this.selectedId = null;
    this.hoveredId = null;
    this.draggingNode = null;
    this.isPanning = false;
    this.panStart = { x: 0, y: 0 };

    this.camera = { x: 0, y: 0, zoom: 1 };
    this.pulsePhase = 0;
    this.reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    this.bindEvents();
    this.resize();
    this.animate();
  }

  getPalette() {
    const cs = getComputedStyle(document.documentElement);
    return {
      bg: cs.getPropertyValue('--bg').trim() || '#0E1015',
      surface: cs.getPropertyValue('--surface').trim() || '#181B22',
      elevated: cs.getPropertyValue('--elevated').trim() || '#232733',
      primary: cs.getPropertyValue('--primary').trim() || '#7247EA',
      accent: cs.getPropertyValue('--accent').trim() || '#A78BFA',
      text: cs.getPropertyValue('--text').trim() || '#ECEEF3',
      muted: cs.getPropertyValue('--muted').trim() || '#9A9FAD',
      danger: cs.getPropertyValue('--danger').trim() || '#FF9B9B',
      success: cs.getPropertyValue('--success').trim() || '#78D9A0',
      warning: cs.getPropertyValue('--warning').trim() || '#F2C77A',
      borderSubtle: cs.getPropertyValue('--border-subtle').trim() || 'rgba(120,128,141,0.25)'
    };
  }

  setData(nodes, edges) {
    const prevPos = new Map(this.nodes.map((n) => [n.id, { x: n.x, y: n.y, vx: n.vx, vy: n.vy }]));
    const w = this.canvas.clientWidth || 800;
    const h = this.canvas.clientHeight || 500;

    this.nodes = nodes.map((n, idx) => {
      const old = prevPos.get(n.id);
      const angle = (idx / Math.max(1, nodes.length)) * Math.PI * 2;
      const spread = Math.min(w, h) * 0.28;
      return {
        ...n,
        x: old ? old.x : w / 2 + Math.cos(angle) * spread + (Math.random() - 0.5) * 30,
        y: old ? old.y : h / 2 + Math.sin(angle) * spread + (Math.random() - 0.5) * 30,
        vx: old ? old.vx : 0,
        vy: old ? old.vy : 0,
        radius: this.computeRadius(n)
      };
    });

    this.nodeMap = new Map(this.nodes.map((n) => [n.id, n]));
    this.edges = edges.filter((e) => this.nodeMap.has(e.source_id) && this.nodeMap.has(e.target_id));
  }

  computeRadius(node) {
    const base =
      node.importance === 'critical'
        ? 18
        : node.importance === 'high'
          ? 14
          : node.importance === 'medium'
            ? 11
            : 9;
    return base + Math.min(8, (node.linkCount || 0) * 1.5);
  }

  nodeColor(node, palette) {
    switch (node.importance) {
      case 'critical':
        return palette.danger;
      case 'high':
        return palette.primary;
      case 'medium':
        return palette.accent;
      default:
        return palette.muted;
    }
  }

  resize() {
    const rect = this.canvas.parentElement.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    this.canvas.width = Math.max(1, Math.floor(rect.width * dpr));
    this.canvas.height = Math.max(1, Math.floor(rect.height * dpr));
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  screenToWorld(sx, sy) {
    return {
      x: (sx - this.camera.x) / this.camera.zoom,
      y: (sy - this.camera.y) / this.camera.zoom
    };
  }

  findNodeAt(wx, wy) {
    for (let i = this.nodes.length - 1; i >= 0; i--) {
      const n = this.nodes[i];
      const dx = wx - n.x;
      const dy = wy - n.y;
      if (dx * dx + dy * dy <= (n.radius + 6) * (n.radius + 6)) {
        return n;
      }
    }
    return null;
  }

  zoomBy(factor) {
    const w = this.canvas.clientWidth;
    const h = this.canvas.clientHeight;
    const cx = w / 2;
    const cy = h / 2;
    const nextZoom = Math.min(2.8, Math.max(0.35, this.camera.zoom * factor));
    const scale = nextZoom / this.camera.zoom;
    this.camera.x = cx - (cx - this.camera.x) * scale;
    this.camera.y = cy - (cy - this.camera.y) * scale;
    this.camera.zoom = nextZoom;
  }

  resetView() {
    this.camera = { x: 0, y: 0, zoom: 1 };
  }

  bindEvents() {
    window.addEventListener('resize', () => this.resize());

    this.canvas.addEventListener('mousedown', (e) => {
      const rect = this.canvas.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;
      const w = this.screenToWorld(sx, sy);
      const hit = this.findNodeAt(w.x, w.y);

      if (hit) {
        this.draggingNode = hit;
        this.selectedId = hit.id;
        this.onSelectNode?.(hit);
      } else {
        this.isPanning = true;
        this.panStart = { x: e.clientX - this.camera.x, y: e.clientY - this.camera.y };
      }
    });

    window.addEventListener('mousemove', (e) => {
      const rect = this.canvas.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;

      if (this.draggingNode) {
        const w = this.screenToWorld(sx, sy);
        this.draggingNode.x = w.x;
        this.draggingNode.y = w.y;
        this.draggingNode.vx = 0;
        this.draggingNode.vy = 0;
        return;
      }

      if (this.isPanning) {
        this.camera.x = e.clientX - this.panStart.x;
        this.camera.y = e.clientY - this.panStart.y;
        return;
      }

      if (sx >= 0 && sy >= 0 && sx <= rect.width && sy <= rect.height) {
        const w = this.screenToWorld(sx, sy);
        const hit = this.findNodeAt(w.x, w.y);
        this.hoveredId = hit ? hit.id : null;
        this.canvas.style.cursor = hit ? 'pointer' : 'grab';
      }
    });

    window.addEventListener('mouseup', () => {
      this.draggingNode = null;
      this.isPanning = false;
    });

    this.canvas.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        const factor = e.deltaY < 0 ? 1.1 : 0.9;
        this.zoomBy(factor);
      },
      { passive: false }
    );
  }

  stepPhysics() {
    const nCount = this.nodes.length;
    if (nCount === 0) return;

    const w = this.canvas.clientWidth || 800;
    const h = this.canvas.clientHeight || 500;
    const cx = w / 2;
    const cy = h / 2;

    // Gentle center gravity
    for (const n of this.nodes) {
      if (n === this.draggingNode) continue;
      n.vx += (cx - n.x) * 0.0012;
      n.vy += (cy - n.y) * 0.0012;
    }

    // Node-node repulsion
    for (let i = 0; i < nCount; i++) {
      for (let j = i + 1; j < nCount; j++) {
        const a = this.nodes[i];
        const b = this.nodes[j];
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const distSq = dx * dx + dy * dy + 0.01;
        const dist = Math.sqrt(distSq);
        const force = Math.min(8, 2200 / distSq);
        const fx = (dx / dist) * force;
        const fy = (dy / dist) * force;
        if (a !== this.draggingNode) {
          a.vx -= fx;
          a.vy -= fy;
        }
        if (b !== this.draggingNode) {
          b.vx += fx;
          b.vy += fy;
        }
      }
    }

    // Edge spring attraction
    for (const e of this.edges) {
      const a = this.nodeMap.get(e.source_id);
      const b = this.nodeMap.get(e.target_id);
      if (!a || !b) continue;
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const dist = Math.sqrt(dx * dx + dy * dy) || 1;
      const targetDist = 140;
      const spring = (dist - targetDist) * 0.012 * (e.strength || 0.7);
      const fx = (dx / dist) * spring;
      const fy = (dy / dist) * spring;
      if (a !== this.draggingNode) {
        a.vx += fx;
        a.vy += fy;
      }
      if (b !== this.draggingNode) {
        b.vx -= fx;
        b.vy -= fy;
      }
    }

    // Integrate with damping
    for (const n of this.nodes) {
      if (n === this.draggingNode) continue;
      n.vx *= 0.86;
      n.vy *= 0.86;
      n.x += n.vx;
      n.y += n.vy;
    }
  }

  draw() {
    const ctx = this.ctx;
    const w = this.canvas.clientWidth;
    const h = this.canvas.clientHeight;
    const palette = this.getPalette();

    ctx.clearRect(0, 0, w, h);
    ctx.save();
    ctx.translate(this.camera.x, this.camera.y);
    ctx.scale(this.camera.zoom, this.camera.zoom);

    const focusId = this.hoveredId || this.selectedId;
    const connectedIds = new Set();
    if (focusId) {
      connectedIds.add(focusId);
      for (const e of this.edges) {
        if (e.source_id === focusId) connectedIds.add(e.target_id);
        if (e.target_id === focusId) connectedIds.add(e.source_id);
      }
    }

    // Draw neural edges
    for (const e of this.edges) {
      const a = this.nodeMap.get(e.source_id);
      const b = this.nodeMap.get(e.target_id);
      if (!a || !b) continue;

      const isFocused = focusId && (e.source_id === focusId || e.target_id === focusId);
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.strokeStyle = isFocused ? palette.accent : palette.borderSubtle;
      ctx.lineWidth = isFocused ? 2 : 1.1;
      ctx.globalAlpha = focusId && !isFocused ? 0.22 : 0.85;
      ctx.stroke();

      // Synaptic pulse along focused edges
      if (isFocused && !this.reducedMotion) {
        const t = (this.pulsePhase % 100) / 100;
        const px = a.x + (b.x - a.x) * t;
        const py = a.y + (b.y - a.y) * t;
        ctx.beginPath();
        ctx.arc(px, py, 3, 0, Math.PI * 2);
        ctx.fillStyle = palette.accent;
        ctx.globalAlpha = 0.95;
        ctx.fill();
      }
    }

    // Draw neurons (nodes)
    for (const n of this.nodes) {
      const isSelected = n.id === this.selectedId;
      const isHovered = n.id === this.hoveredId;
      const dimmed = focusId && !connectedIds.has(n.id);
      const color = this.nodeColor(n, palette);

      ctx.globalAlpha = dimmed ? 0.28 : 1;

      // Subtle outer neural halo for selected/hovered or critical nodes
      if (isSelected || isHovered || n.importance === 'critical') {
        ctx.beginPath();
        ctx.arc(n.x, n.y, n.radius + (isSelected ? 7 : 4), 0, Math.PI * 2);
        ctx.strokeStyle = isSelected ? palette.accent : color;
        ctx.lineWidth = isSelected ? 2 : 1;
        ctx.globalAlpha = dimmed ? 0.15 : 0.45;
        ctx.stroke();
      }

      ctx.globalAlpha = dimmed ? 0.3 : 1;
      ctx.beginPath();
      ctx.arc(n.x, n.y, n.radius, 0, Math.PI * 2);
      ctx.fillStyle = palette.surface;
      ctx.fill();
      ctx.lineWidth = isSelected ? 2.5 : 1.75;
      ctx.strokeStyle = color;
      ctx.stroke();

      // Inner core dot
      ctx.beginPath();
      ctx.arc(n.x, n.y, Math.max(3, n.radius * 0.34), 0, Math.PI * 2);
      ctx.fillStyle = color;
      ctx.fill();

      // Label
      ctx.font = '500 12px system-ui, -apple-system, "Segoe UI", sans-serif';
      ctx.fillStyle = palette.text;
      ctx.textAlign = 'center';
      const label = n.title.length > 26 ? `${n.title.slice(0, 25)}…` : n.title;
      ctx.fillText(label, n.x, n.y + n.radius + 15);
    }

    ctx.restore();
    ctx.globalAlpha = 1;
  }

  animate() {
    this.stepPhysics();
    this.draw();
    this.pulsePhase += 1.2;
    requestAnimationFrame(() => this.animate());
  }
}

window.NeuralKnowledgeGraph = NeuralKnowledgeGraph;
