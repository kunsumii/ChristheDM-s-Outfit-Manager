/*
 * Layered Token Art (FoundryVTT v13)
 *
 * Adds a simple token-layering system that can stack multiple images/spritesheets on a single token.
 * When the base token is animated by Pokemon Assets spritesheets, each layer follows the same
 * frame/direction by matching the base token's current texture frame rectangle.
 */

const MODULE_ID = "layered-token-art";
const DEFAULT_TAB_ID = "default";

// -----------------------------
// Utilities
// -----------------------------

function getTokenDocumentFromApp(app) {
  // Foundry sheets can expose the TokenDocument under a few different properties
  // depending on sheet class and Foundry version.
  return (
    app?.token ??
    app?.document ??
    app?.object ??
    app?.options?.document ??
    app?.options?.token ??
    null
  );
}

function safeArray(v) {
  return Array.isArray(v) ? v : [];
}

function clampNumber(n, fallback = 0) {
  const x = Number(n);
  return Number.isFinite(x) ? x : fallback;
}

function getPrimaryTokenContainer() {
  // Prefer the dedicated token container if it exists.
  return canvas?.primary?.tokens ?? canvas?.primary?.children?.find?.(c => c?.name === "tokens") ?? canvas?.primary;
}

function getLayerParentForToken(token) {
  // Pokemon Assets and core v13 primary rendering attach the token mesh into the PrimaryCanvasGroup.
  // The safest place for our layer meshes is alongside the base mesh.
  return token?.mesh?.parent ?? getPrimaryTokenContainer();
}


function adoptPrimarySortKeys(mesh, token, baseMesh = null) {
  if (!mesh) return;
  const base = baseMesh ?? token?.mesh;
  const tokensLayer =
    foundry?.canvas?.groups?.PrimaryCanvasGroup?.SORT_LAYERS?.TOKENS ??
    canvas?.primary?.constructor?.SORT_LAYERS?.TOKENS ??
    700;

  const sortLayer = clampNumber(base?.sortLayer, tokensLayer);
  const sort = clampNumber(base?.sort, 0);
  const elevation = Number.isFinite(base?.elevation) ? base.elevation : clampNumber(token?.document?.elevation, 0);

  // Force primary sorting keys to match the base token mesh so these layers sort "with" the token.
  try { Object.defineProperty(mesh, "sortLayer", { configurable: true, get: () => sortLayer }); } catch (err) { /* ignore */ }
  try { Object.defineProperty(mesh, "sort", { configurable: true, get: () => sort }); } catch (err) { /* ignore */ }
  try { Object.defineProperty(mesh, "elevation", { configurable: true, get: () => elevation }); } catch (err) { /* ignore */ }
}


function hasOurFlagChange(changes) {
  if (!changes) return false;
  // Most common: expanded changes.flags[moduleId]
  if (changes.flags && Object.prototype.hasOwnProperty.call(changes.flags, MODULE_ID)) return true;
  // Sometimes delivered as a dotted path (flattened update)
  if (foundry.utils.getProperty(changes, `flags.${MODULE_ID}`) !== undefined) return true;
  // Or as root keys like "flags.layered-token-art.enabled"
  return Object.keys(changes).some(k => k === `flags.${MODULE_ID}` || k.startsWith(`flags.${MODULE_ID}.`));
}

function wrapMethod(proto, method, wrapper) {
  const original = proto?.[method];
  if (typeof original !== "function") return;
  if (original.__lta_wrapped) return;

  const wrapped = function (...args) {
    return wrapper.call(this, original.bind(this), ...args);
  };
  wrapped.__lta_wrapped = true;
  wrapped.__lta_original = original;
  proto[method] = wrapped;
}

// -----------------------------
// Token Layer Manager App
// -----------------------------

class LayeredTokenArtManager extends FormApplication {
  constructor(tokenDocument, { tokenConfigApp = null } = {}) {
    super(tokenDocument, {});
    this.tokenDocument = tokenDocument;
    this.tokenConfigApp = tokenConfigApp;

    // Work on a local copy; only persist to flags on Save.
    this._workingEnabled = !!tokenDocument.getFlag(MODULE_ID, "enabled");
    this._workingLayers = safeArray(tokenDocument.getFlag(MODULE_ID, "layers")).map(l => ({
      src: String(l?.src ?? ""),
      height: clampNumber(l?.height, 0),
      outfit: l?.outfit ? String(l.outfit) : "",
      visible: l?.visible === false ? false : true
    }));
  }

  static get defaultOptions() {
    return foundry.utils.mergeObject(super.defaultOptions, {
      id: "layered-token-art-manager",
      title: "Layered Token Art",
      template: `modules/${MODULE_ID}/templates/layer-manager.hbs`,
      classes: [MODULE_ID, "layered-token-art"],
      width: 720,
      height: "auto",
      closeOnSubmit: true,
      submitOnChange: false,
      resizable: true
    });
  }

  getData(options = {}) {
    const doc = this.tokenDocument;
    const enabled = !!this._workingEnabled;
    const layers = safeArray(this._workingLayers).map(l => ({
      src: String(l?.src ?? ""),
      height: clampNumber(l?.height, 0),
      outfit: l?.outfit ? String(l.outfit) : "",
      visible: l?.visible === false ? false : true
    }));
    const baseSrc = doc?.texture?.src ?? doc?.img ?? "";

    return {
      ...super.getData(options),
      enabled,
      baseSrc,
      layers
    };
  }

  activateListeners(html) {
    super.activateListeners(html);

    const stash = () => {
      try {
        const enabled = !!html.find("input[name='enabled']")?.prop("checked");
        const layers = [];
        html.find("tr[data-idx]").each((_, tr) => {
          const src = String(tr.querySelector("input[name$='.src']")?.value ?? "");
          const height = clampNumber(tr.querySelector("input[name$='.height']")?.value, 0);
          const outfit = String(tr.querySelector("input[name$='.outfit']")?.value ?? "").trim();
          const visRaw = tr.querySelector("input[name$='.visible']")?.value;
          const visible = String(visRaw ?? "1") !== "0";
          const entry = { src, height };
          if (outfit) entry.outfit = outfit;
          entry.visible = visible;
          layers.push(entry);
        });
        this._workingEnabled = enabled;
        this._workingLayers = layers;
      } catch (err) {
        // ignore
      }
    };

    const persistNow = async () => {
      // Persist only non-empty sources.
      const layers = safeArray(this._workingLayers)
        .map(l => ({
          src: String(l?.src ?? "").trim(),
          height: clampNumber(l?.height, 0),
          visible: l?.visible === false ? false : true,
          outfit: l?.outfit ? String(l.outfit) : ""
        }))
        .filter(l => !!l.src)
        .map(l => {
          const out = { src: l.src, height: l.height, visible: l.visible };
          if (l.outfit) out.outfit = l.outfit;
          return out;
        });

      await this.tokenDocument.setFlag(MODULE_ID, "layers", layers);
      try {
        const obj = this.tokenDocument?.object;
        if (obj) {
          await rebuildLayerMeshes(obj);
          syncLayerTransforms(obj);
        }
      } catch (err) {
        // ignore
      }
    };

    html.on("click", "[data-action='add']", ev => {
      ev.preventDefault();
      stash();
      this._workingLayers.push({ src: "", height: 1, visible: true });
      this.render(false);
    });

    html.on("click", "[data-action='delete']", ev => {
      ev.preventDefault();
      stash();
      const tr = ev.currentTarget.closest("tr[data-idx]");
      const idx = Number(tr?.dataset?.idx);
      if (!Number.isInteger(idx)) return;
      this._workingLayers.splice(idx, 1);
      this.render(false);
    });

    html.on("click", "[data-action='sort']", ev => {
      ev.preventDefault();
      stash();
      this._workingLayers.sort((a, b) => clampNumber(a?.height, 0) - clampNumber(b?.height, 0));
      this.render(false);
    });

    html.on("click", "[data-action='browse']", ev => {
      ev.preventDefault();
      const tr = ev.currentTarget.closest("tr[data-idx]");
      const idx = Number(tr?.dataset?.idx);
      if (!Number.isInteger(idx)) return;
      const input = tr.querySelector("input[name$='.src']");
      if (!input) return;

      const picker = new FilePicker({
        type: "image",
        current: input.value,
        callback: path => {
          input.value = path;
        }
      });
      picker.render(true);
    });

    // Toggle visibility immediately (no need to Save).
    html.on("click", "[data-action='toggleVis']", async ev => {
      ev.preventDefault();
      stash();
      const tr = ev.currentTarget.closest("tr[data-idx]");
      const idx = Number(tr?.dataset?.idx);
      if (!Number.isInteger(idx)) return;
      const cur = this._workingLayers?.[idx];
      if (!cur) return;
      cur.visible = cur.visible === false ? true : false;

      // Update the row UI without re-rendering.
      const hidden = tr.querySelector("input[name$='.visible']");
      if (hidden) hidden.value = cur.visible ? "1" : "0";
      const icon = tr.querySelector(".lta-vis i");
      if (icon) {
        icon.classList.toggle("fa-eye", !!cur.visible);
        icon.classList.toggle("fa-eye-slash", !cur.visible);
      }

      await persistNow();
    });

    html.on("click", "[data-action='close']", ev => {
      ev.preventDefault();
      this.close();
    });
  }

  async _updateObject(event, formData) {
    const expanded = foundry.utils.expandObject(formData);
    const enabled = !!expanded.enabled;

    // Layers come in as layers.{idx}.{field}
    const layersObj = expanded.layers ?? {};
    const layers = Object.values(layersObj)
      .map(l => {
        const src = String(l?.src ?? "").trim();
        const height = clampNumber(l?.height, 0);
        const outfit = String(l?.outfit ?? "").trim();
        const visible = String(l?.visible ?? "1") !== "0" && l?.visible !== false;
        const entry = { src, height };
        if (outfit) entry.outfit = outfit;
        entry.visible = visible;
        return entry;
      })
      .filter(l => !!l.src);

    await this.tokenDocument.setFlag(MODULE_ID, "enabled", enabled);
    await this.tokenDocument.setFlag(MODULE_ID, "layers", layers);

    // Apply immediately to the live token if we're editing a placed token.
    try {
      const obj = this.tokenDocument?.object;
      if (obj) {
        await rebuildLayerMeshes(obj);
        syncLayerTransforms(obj);
      }
    } catch (err) {
      // ignore
    }

    // Re-render the token config app (summary text) if it's open.
    try {
      this.tokenConfigApp?.render?.(false);
    } catch (err) {
      // ignore
    }
  }
}

// -----------------------------
// Token Config injection
// -----------------------------

function injectTokenConfig(app, html) {
  // Foundry v13+ passes an HTMLElement into render hooks. Normalize to jQuery.
  html = html?.jquery ? html : $(html);

  const doc = getTokenDocumentFromApp(app);
  if (!doc) return;

  const enabled = !!doc.getFlag(MODULE_ID, "enabled");
  const layers = safeArray(doc.getFlag(MODULE_ID, "layers"));

  // Avoid double-inject.
  if (html.find(`.lta-token-config[data-appid='${app.appId}']`).length) return;

  const section = $(`
    <div class="form-group lta-token-config" data-appid="${app.appId}">
      <label>Layer Token Art</label>
      <div class="form-fields">
        <input type="checkbox" class="lta-enabled" ${enabled ? "checked" : ""}>
        <button type="button" class="lta-manage"><i class="fa-solid fa-layer-group"></i> Manage Layers</button>
        <span class="lta-summary">${layers.length} layer${layers.length === 1 ? "" : "s"}</span>
      </div>
      <p class="hint">Adds extra images/spritesheets above or below the base token art. Uses Height (higher = on top). Designed for Pokemon Assets spritesheets.</p>
    </div>
  `);

  // Place the section in the Appearance tab.
  const appearanceTab = html.find('.tab[data-tab="appearance"]');
  const searchRoot = appearanceTab.length ? appearanceTab : html;
  const textureRow = searchRoot.find("[name='texture.src']").closest('.form-group');

  if (textureRow.length) textureRow.first().after(section);
  else if (appearanceTab.length) appearanceTab.append(section);
  else html.find('form').append(section);

  section.find(".lta-enabled").on("change", async ev => {
    const checked = !!ev.currentTarget.checked;
    await doc.setFlag(MODULE_ID, "enabled", checked);

    // If it exists on canvas, apply immediately.
    try {
      const obj = doc?.object;
      if (obj) {
        await rebuildLayerMeshes(obj);
        syncLayerTransforms(obj);
      }
    } catch (err) {
      // ignore
    }
  });

  section.find(".lta-manage").on("click", ev => {
    ev.preventDefault();
    new LayeredTokenArtManager(doc, { tokenConfigApp: app }).render(true);
  });
}

// -----------------------------
// Token rendering integration
// -----------------------------

async function loadTexture(src) {
  try {
    return await foundry.canvas.loadTexture(src, { fallback: CONST.DEFAULT_TOKEN });
  } catch (err) {
    console.warn(`${MODULE_ID} | Failed to load texture`, src, err);
    return null;
  }
}

function destroyLayerMeshes(token) {
  const entries = safeArray(token?._ltaLayerMeshes);
  token._ltaLayerMeshes = [];

  for (const e of entries) {
    try {
      e?.mesh?.parent?.removeChild?.(e.mesh);
      e?.mesh?.destroy?.({ children: true });
    } catch (err) {
      // ignore
    }
    try {
      // Do not destroy baseTexture (shared cache), but destroy the Texture wrapper.
      e?.texture?.destroy?.(false);
    } catch (err) {
      // ignore
    }
  }
}

function getBaseFrameData(token) {
  const baseTex = token?.mesh?.texture;
  const bt = baseTex?.baseTexture;
  if (!baseTex || !bt) return null;

  const bw = bt.width ?? bt.realWidth ?? bt.resource?.width;
  const bh = bt.height ?? bt.realHeight ?? bt.resource?.height;
  if (!bw || !bh) return null;

  const fr = baseTex.frame;
  if (!fr) return null;

  return {
    baseWidth: bw,
    baseHeight: bh,
    frame: { x: fr.x, y: fr.y, width: fr.width, height: fr.height }
  };
}

function syncOneLayerFrame(baseFrameData, layerEntry) {
  const { baseWidth: bw, baseHeight: bh, frame } = baseFrameData;
  const bt = layerEntry?.baseTexture;
  const tex = layerEntry?.texture;
  if (!bt || !tex) return;

  const lw = bt.width ?? bt.realWidth ?? bt.resource?.width;
  const lh = bt.height ?? bt.realHeight ?? bt.resource?.height;
  if (!lw || !lh) return;

  const rx = frame.x / bw;
  const ry = frame.y / bh;
  const rw = frame.width / bw;
  const rh = frame.height / bh;

  const rect = layerEntry._frameRect ?? (layerEntry._frameRect = new PIXI.Rectangle(0, 0, 1, 1));
  rect.x = Math.round(rx * lw);
  rect.y = Math.round(ry * lh);
  rect.width = Math.max(1, Math.round(rw * lw));
  rect.height = Math.max(1, Math.round(rh * lh));

  // Keep the texture's "original" size aligned with the frame size.
  // (Otherwise some Pixi versions may treat the texture as full-sheet sized.)
  const orig = layerEntry._origRect ?? (layerEntry._origRect = new PIXI.Rectangle(0, 0, 1, 1));
  orig.x = 0;
  orig.y = 0;
  orig.width = rect.width;
  orig.height = rect.height;

  tex.frame = rect;
  tex.orig = orig;
  tex.trim = null;
  tex.updateUvs?.();
}

function syncLayerTransforms(token) {
  const base = token?.mesh;
  if (!base) return;

  const entries = safeArray(token?._ltaLayerMeshes);
  if (!entries.length) return;

  const baseFrameData = getBaseFrameData(token);

  // Copy baseline render state.
  const parent = getLayerParentForToken(token);
  if (parent && "sortableChildren" in parent && parent.sortableChildren === false) parent.sortableChildren = true;

  for (const e of entries) {
    const m = e.mesh;
    if (!m) continue;

    // Ensure in correct parent.
    if (parent && m.parent !== parent) {
      try {
        m.parent?.removeChild?.(m);
        parent.addChild(m);
      } catch (err) {
        // ignore
      }
    }

    // Match base transform.
    try {
      // Position first (matches the base mesh's local coordinates in the parent).
      m.position?.set?.(base.position.x, base.position.y);

      // Anchor MUST match the base mesh (Pokemon Assets spritesheets frequently rely on a non-default anchor).
      const ax = base?.anchor?.x ?? base?._anchor?.x ?? token?.document?.texture?.anchorX ?? 0.5;
      const ay = base?.anchor?.y ?? base?._anchor?.y ?? token?.document?.texture?.anchorY ?? 0.5;
      if (m?.anchor?.set) m.anchor.set(ax, ay);
      if (m?._anchor?.set) m._anchor.set(ax, ay);

      // Size and scale.
      if ("width" in m && "width" in base && Number.isFinite(base.width)) m.width = base.width;
      if ("height" in m && "height" in base && Number.isFinite(base.height)) m.height = base.height;
      if (m.scale && base.scale) m.scale.set(base.scale.x, base.scale.y);

      // Rotation.
      if ("rotation" in m) m.rotation = base.rotation;
      if ("angle" in m) m.angle = base.angle;

      // Pivot: only copy pivot when we don't have an anchor property to drive origin alignment.
      const hasAnchor = !!(m?.anchor && base?.anchor);
      if (!hasAnchor && "pivot" in m && base.pivot) m.pivot.set(base.pivot.x, base.pivot.y);
      if ("alpha" in m) m.alpha = base.alpha;
      if ("tint" in m) m.tint = base.tint;
      const layerVisible = e?.visible === false ? false : true;
      if ("visible" in m) m.visible = !!base.visible && layerVisible;
      if ("renderable" in m) m.renderable = !!base.renderable && layerVisible;
      if ("blendMode" in m) m.blendMode = base.blendMode;

      // These exist on primary meshes.
      if ("paddingX" in m && "paddingX" in base) m.paddingX = base.paddingX;
      if ("paddingY" in m && "paddingY" in base) m.paddingY = base.paddingY;
      if ("pluginName" in m && "pluginName" in base) m.pluginName = base.pluginName;
      if ("filters" in m && "filters" in base) m.filters = base.filters;

      // Keep relative ordering within the token.
      const h = clampNumber(e.height, 0);
      const baseZ = clampNumber(base.zIndex, 0);
      adoptPrimarySortKeys(m, token, base);

      m.zIndex = baseZ + h;
    } catch (err) {
      // ignore
    }

    // Match animation frame rectangle (when applicable).
    if (baseFrameData) syncOneLayerFrame(baseFrameData, e);

    // Ensure the mesh points at the same texture object after UV updates.
    try {
      if (m.texture !== e.texture) m.texture = e.texture;
    } catch (err) {
      // ignore
    }
  }

  // Re-sort the primary container now that we adjusted zIndex ordering.
  try { getLayerParentForToken(token)?.sortChildren?.(); } catch (err) { /* ignore */ }
}

async function rebuildLayerMeshes(token) {
  destroyLayerMeshes(token);

  const doc = token?.document;
  if (!doc) return;

  const enabled = !!doc.getFlag(MODULE_ID, "enabled");
  if (!enabled) return;

  const layers = safeArray(doc.getFlag(MODULE_ID, "layers"))
    .map(l => ({
      src: String(l?.src ?? "").trim(),
      height: clampNumber(l?.height, 0),
      visible: l?.visible === false ? false : true,
      outfit: l?.outfit ? String(l.outfit) : ""
    }))
    .filter(l => !!l.src)
    .sort((a, b) => a.height - b.height);

  if (!layers.length) return;

  // Need base mesh to exist.
  const baseMesh = token.mesh;
  if (!baseMesh) return;

  const parent = getLayerParentForToken(token);
  if (!parent) return;
  if (parent && "sortableChildren" in parent && parent.sortableChildren === false) parent.sortableChildren = true;

  token._ltaLayerMeshes = [];

  // Create a primary mesh per layer.
  for (const layer of layers) {
    const tex0 = await loadTexture(layer.src);
    if (!tex0) continue;

    // Clone the loaded texture so we can alter the frame rect without touching the cached texture.
    let tex = null;
    if (typeof tex0.clone === "function") tex = tex0.clone();
    else {
      try {
        tex = new PIXI.Texture(tex0.baseTexture);
      } catch (err) {
        tex = tex0; // Last resort.
      }
    }

    const bt = tex?.baseTexture ?? tex0?.baseTexture;
    if (!bt) continue;

    let mesh = null;
    // Try to create a primary mesh that matches the base mesh as closely as possible.
    try {
      if (typeof baseMesh.clone === "function") {
        mesh = baseMesh.clone();
        mesh.texture = tex;
      }
    } catch (err) {
      mesh = null;
    }

    if (!mesh) {
      const MeshClass = baseMesh?.constructor
        ?? foundry?.canvas?.primary?.TokenMesh
        ?? foundry?.canvas?.primary?.PrimarySpriteMesh;

      // Try a few constructor signatures.
      try {
        mesh = new MeshClass({ object: token });
      } catch (err1) {
        try {
          mesh = new MeshClass(token);
        } catch (err2) {
          try {
            mesh = new MeshClass({ object: token, texture: tex });
          } catch (err3) {
            mesh = new foundry.canvas.primary.PrimarySpriteMesh({ object: token });
          }
        }
      }

      try {
        mesh.texture = tex;
      } catch (err) {
        // ignore
      }

      // Ensure shader matches base so lighting/vision behave similarly.
      try {
        const shaderClass = baseMesh?.shader?.constructor ?? baseMesh?.shaderClass;
        if (shaderClass && typeof mesh.setShaderClass === "function") mesh.setShaderClass(shaderClass);
      } catch (err) {
        // ignore
      }
    }

    // Prevent interaction.
    try {
      mesh.eventMode = "none";
      mesh.interactive = false;
      mesh.interactiveChildren = false;
    } catch (err) {
      // ignore
    }

    // Adopt primary sort keys (critical so our meshes can render above the base token when height > 0).
    adoptPrimarySortKeys(mesh, token, baseMesh);

    // Ensure the mesh knows which Token it belongs to (used by some primary sorting rules).
    try { if ("object" in mesh) mesh.object = token; } catch (err) { /* ignore */ }

    // Add to primary container.
    try {
      parent.addChild(mesh);
    } catch (err) {
      // ignore
    }

    token._ltaLayerMeshes.push({
      src: layer.src,
      height: layer.height,
      visible: layer.visible === false ? false : true,
      outfit: layer.outfit ? String(layer.outfit) : "",
      mesh,
      texture: tex,
      baseTexture: bt,
      _frameRect: null
    });
  }

  // Initial sync.
  syncLayerTransforms(token);
}

function patchTokenRendering() {
  const TokenClass = CONFIG.Token?.objectClass;
  if (!TokenClass?.prototype) return;
  if (TokenClass.prototype.__lta_patched) return;
  TokenClass.prototype.__lta_patched = true;

  // After draw, build layers.
  wrapMethod(TokenClass.prototype, "_draw", async function (original, ...args) {
    const result = await original(...args);
    try {
      await rebuildLayerMeshes(this);
    } catch (err) {
      console.error(`${MODULE_ID} | rebuild after _draw failed`, err);
    }
    return result;
  });

  // Keep layers synced during animation.
  wrapMethod(TokenClass.prototype, "_onAnimationUpdate", function (original, ...args) {
    const result = original(...args);
    try { syncLayerTransforms(this); } catch (err) { /* ignore */ }
    return result;
  });

  // Keep layers synced on standard refresh points.
  for (const m of ["_refreshPosition", "_refreshSize", "_refreshRotation", "_refreshState", "_refreshMesh"]) {
    wrapMethod(TokenClass.prototype, m, function (original, ...args) {
      const result = original(...args);
      try { syncLayerTransforms(this); } catch (err) { /* ignore */ }
      return result;
    });
  }

  // Cleanup.
  for (const m of ["clear", "_destroy"]) {
    wrapMethod(TokenClass.prototype, m, function (original, ...args) {
      try { destroyLayerMeshes(this); } catch (err) { /* ignore */ }
      return original(...args);
    });
  }
}

function changesAffectLTA(changes) {
  if (!changes) return false;
  // Common expanded form: {flags:{[MODULE_ID]:{...}}}
  if (changes.flags && typeof changes.flags === "object" && MODULE_ID in changes.flags) return true;
  // Some updates come in flattened: {"flags.layered-token-art.enabled": true}
  for (const k of Object.keys(changes)) {
    if (k === `flags.${MODULE_ID}`) return true;
    if (k.startsWith(`flags.${MODULE_ID}.`)) return true;
  }
  // Fallback: deep property access (covers a few edge cases)
  try {
    const v = foundry.utils.getProperty(changes, `flags.${MODULE_ID}`);
    if (v !== undefined) return true;
  } catch (err) {
    // ignore
  }
  return false;
}

async function applyLayersToTokenDocument(doc) {
  const obj = doc?.object;
  if (!obj) return;
  try {
    await rebuildLayerMeshes(obj);
    syncLayerTransforms(obj);
  } catch (err) {
    console.error(`${MODULE_ID} | Failed applying layers`, err);
  }
}


// -----------------------------
// Outfits (global) + Auto Equip Sync
// -----------------------------

function sanitizeTabList(raw) {
  const list = safeArray(raw).map(t => ({
    id: String(t?.id ?? "").trim(),
    name: String(t?.name ?? "").trim()
  })).filter(t => !!t.id && !!t.name);

  // Ensure a stable default tab exists.
  const rawDefault = list.find(t => t.id === DEFAULT_TAB_ID);
  const out = [{ id: DEFAULT_TAB_ID, name: rawDefault?.name || "Unsorted" }];

  const seen = new Set([DEFAULT_TAB_ID]);
  for (const t of list) {
    if (t.id === "all") continue;
    if (seen.has(t.id)) continue;
    seen.add(t.id);
    out.push({ id: t.id, name: t.name });
  }

  return out.length ? out : [{ id: DEFAULT_TAB_ID, name: "Unsorted" }];
}

function getOutfitTabs() {
  try {
    return sanitizeTabList(game.settings.get(MODULE_ID, "outfitTabs"));
  } catch (err) {
    return [{ id: DEFAULT_TAB_ID, name: "Unsorted" }];
  }
}

async function setOutfitTabs(tabs) {
  const sanitized = sanitizeTabList(tabs).map(t => ({ id: t.id, name: t.name }));
  await game.settings.set(MODULE_ID, "outfitTabs", sanitized);
}

function sanitizeOutfitList(raw) {
  const list = safeArray(raw).map(o => ({
    name: String(o?.name ?? "").trim(),
    src: String(o?.src ?? "").trim(),
    height: clampNumber(o?.height, 0),
    tabId: String(o?.tabId ?? DEFAULT_TAB_ID).trim() || DEFAULT_TAB_ID
  })).filter(o => !!o.name && !!o.src);

  // Unique by name (case-sensitive, since Foundry item names are case-sensitive in matching).
  const seen = new Set();
  const out = [];
  for (const o of list) {
    if (seen.has(o.name)) continue;
    seen.add(o.name);
    out.push(o);
  }
  return out;
}

function getOutfits() {
  try {
    return sanitizeOutfitList(game.settings.get(MODULE_ID, "outfits"));
  } catch (err) {
    return [];
  }
}

async function setOutfits(outfits, { syncActors = true } = {}) {
  const sanitized = sanitizeOutfitList(outfits);
  await game.settings.set(MODULE_ID, "outfits", sanitized);

  if (syncActors) {
    try {
      for (const a of game.actors ?? []) scheduleOutfitSync(a);
    } catch (err) {
      // ignore
    }
  }
}

function isItemEquipped(item) {
  const sys = item?.system ?? item?.data?.data ?? {};
  const v = sys?.equipped;
  if (typeof v === "boolean") return v;
  if (typeof v?.value === "boolean") return v.value;
  if (typeof v?.active === "boolean") return v.active;
  if (typeof v === "string") return v === "equipped" || v === "worn";

  const worn = sys?.worn;
  if (typeof worn === "boolean") return worn;
  if (typeof worn?.value === "boolean") return worn.value;

  // Some systems track "attuned"/"carried"; we intentionally do not treat those as equipped.
  return false;
}

function getEquippedItemNames(actor) {
  const names = new Set();
  try {
    for (const it of actor?.items ?? []) {
      if (!it?.name) continue;
      if (isItemEquipped(it)) names.add(String(it.name));
    }
  } catch (err) {
    // ignore
  }
  return names;
}

function mergeOutfitLayers(existingLayers, outfitsByName, equippedNames) {
  const layers = safeArray(existingLayers).map(l => ({ ...l }));
  // Remove outfit layers that are no longer equipped or no longer defined.
  for (let i = layers.length - 1; i >= 0; i--) {
    const l = layers[i];
    const outfitName = l?.outfit ? String(l.outfit) : "";
    if (!outfitName) continue;
    if (!equippedNames.has(outfitName) || !outfitsByName.has(outfitName)) {
      layers.splice(i, 1);
      continue;
    }

    // Keep outfit layers up-to-date with the current Outfit definition
    // while preserving any per-layer visibility toggles.
    const def = outfitsByName.get(outfitName);
    if (def) {
      l.src = def.src;
      l.height = def.height;
      if (l.visible !== false) l.visible = true;
    }
  }

  // Add missing outfit layers.
  for (const outfitName of equippedNames) {
    const def = outfitsByName.get(outfitName);
    if (!def) continue;
    const already = layers.some(l => String(l?.outfit ?? "") === outfitName);
    if (already) continue;
    layers.push({ src: def.src, height: def.height, outfit: outfitName, visible: true });
  }

  // Stable-ish sort by height, then outfit/manual, then src to keep UI readable.
  layers.sort((a, b) => {
    const ha = clampNumber(a?.height, 0);
    const hb = clampNumber(b?.height, 0);
    if (ha !== hb) return ha - hb;
    const oa = a?.outfit ? 1 : 0;
    const ob = b?.outfit ? 1 : 0;
    if (oa !== ob) return oa - ob; // manual first, then outfit
    const sa = String(a?.src ?? "");
    const sb = String(b?.src ?? "");
    return sa.localeCompare(sb);
  });

  return layers;
}

const _outfitSyncTimers = new Map();

function scheduleOutfitSync(actor) {
  if (!actor) return;
  const id = actor.id ?? actor._id;
  if (!id) return;
  const prev = _outfitSyncTimers.get(id);
  if (prev) clearTimeout(prev);

  _outfitSyncTimers.set(id, setTimeout(() => {
    _outfitSyncTimers.delete(id);
    syncActorOutfits(actor).catch(err => console.error(`${MODULE_ID} | outfit sync failed`, err));
  }, 50));
}

async function syncActorOutfits(actor) {
  if (!actor) return;
  const isTokenActor = !!actor.isToken;
  const baseActor = isTokenActor ? (game.actors?.get(actor.id) ?? null) : actor;
  // Avoid loops from our own updates.
  // (We don't have options here; we gate in hooks.)

  const outfits = getOutfits();
  const outfitsByName = new Map(outfits.map(o => [o.name, o]));

  const equipped = getEquippedItemNames(actor);

  // If no outfits are defined, we still remove any previously auto-added outfit layers.
  const anyMatch = outfits.length ? [...equipped].some(n => outfitsByName.has(n)) : false;


  // Prototype token layers (for manage layers UI on the actor)
  try {
    if (!isTokenActor && baseActor) {
      const pt = baseActor.prototypeToken;
    const ptLayers = safeArray(foundry.utils.getProperty(pt, `flags.${MODULE_ID}.layers`) ?? []);
    const nextPtLayers = mergeOutfitLayers(ptLayers, outfitsByName, equipped);

    const enabled = !!foundry.utils.getProperty(pt, `flags.${MODULE_ID}.enabled`);
    const shouldEnable = enabled || nextPtLayers.some(l => !!l?.outfit) || anyMatch;

    const updates = {};
    foundry.utils.setProperty(updates, `prototypeToken.flags.${MODULE_ID}.layers`, nextPtLayers);
    if (shouldEnable) foundry.utils.setProperty(updates, `prototypeToken.flags.${MODULE_ID}.enabled`, true);

    // Only update if changed
    const changed = JSON.stringify(ptLayers) !== JSON.stringify(nextPtLayers) || (shouldEnable && !enabled);
    if (changed) {
      await baseActor.update(updates, { ltaOutfitSync: true });
    }
    }
  } catch (err) {
    // ignore
  }

// Active placed tokens (linked or unlinked)
try {
  const tokenDocs = [];
  const seen = new Set();

  // If the equip/unequip happened on a synthetic (token) actor, sync just that token.
  if (isTokenActor && actor?.token) {
    tokenDocs.push(actor.token);
  } else if (baseActor && typeof baseActor.getActiveTokens === "function") {
    // getActiveTokens(false, false) returns Token placeables for ALL tokens (linked + unlinked)
    const toks = baseActor.getActiveTokens(false, false) ?? baseActor.getActiveTokens() ?? [];
    for (const t of toks) {
      if (!t) continue;
      const doc = t?.document ?? t; // Token -> TokenDocument, or TokenDocument directly
      if (!doc) continue;
      const key = doc.uuid ?? `${doc.parent?.id ?? "scene"}:${doc.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      tokenDocs.push(doc);
    }
  }

  for (const doc of tokenDocs) {
    if (!doc?.update || typeof doc.getFlag !== "function") continue;

    const exLayers = safeArray(doc.getFlag(MODULE_ID, "layers") ?? []);
    const nextLayers = mergeOutfitLayers(exLayers, outfitsByName, equipped);

    const enabled = !!doc.getFlag(MODULE_ID, "enabled");
    const shouldEnable = enabled || nextLayers.some(l => !!l?.outfit) || anyMatch;

    const changed = JSON.stringify(exLayers) !== JSON.stringify(nextLayers) || (shouldEnable && !enabled);
    if (!changed) continue;

    const up = {};
    foundry.utils.setProperty(up, `flags.${MODULE_ID}.layers`, nextLayers);
    if (shouldEnable) foundry.utils.setProperty(up, `flags.${MODULE_ID}.enabled`, true);

    await doc.update(up, { ltaOutfitSync: true });

    // Apply immediately (if on current canvas)
    try { await applyLayersToTokenDocument(doc); } catch (err) { /* ignore */ }
  }
} catch (err) {
  // ignore
}
}

function changesAffectEquipState(changes) {
  if (!changes) return true;
  // Name changes matter (matching by name)
  if (changes.name !== undefined) return true;
  // Expanded object
  const eq = foundry.utils.getProperty(changes, "system.equipped");
  if (eq !== undefined) return true;
  const worn = foundry.utils.getProperty(changes, "system.worn");
  if (worn !== undefined) return true;

  // Flattened keys
  for (const k of Object.keys(changes)) {
    if (k === "name") return true;
    if (k.startsWith("system.equipped")) return true;
    if (k.startsWith("system.worn")) return true;
  }
  return false;
}

class OutfitManagerApp extends FormApplication {
  static _instance = null;

  static open() {
    if (OutfitManagerApp._instance) {
      OutfitManagerApp._instance.render(true);
      return OutfitManagerApp._instance;
    }
    OutfitManagerApp._instance = new OutfitManagerApp();
    OutfitManagerApp._instance.render(true);
    return OutfitManagerApp._instance;
  }

  constructor(...args) {
    super({}, ...args);
    this._workingTabs = getOutfitTabs();
    this._workingOutfits = getOutfits();
    this._activeTabId = "all";
    this._searchTerm = "";
  }

  static get defaultOptions() {
    return foundry.utils.mergeObject(super.defaultOptions, {
      id: "lta-outfit-manager",
      title: "Layered Token Art: Outfit Manager",
      template: `modules/${MODULE_ID}/templates/outfit-manager.hbs`,
      classes: [MODULE_ID, "layered-token-art", "lta-outfit-manager"],
      width: 980,
      height: 700,
      closeOnSubmit: true,
      submitOnChange: false,
      resizable: true
    });
  }

  getData(options = {}) {
    const tabs = safeArray(this._workingTabs).map(t => ({
      id: String(t?.id ?? "").trim(),
      name: String(t?.name ?? "").trim(),
      deletable: String(t?.id ?? "").trim() !== DEFAULT_TAB_ID
    })).filter(t => !!t.id && !!t.name);

    const tabIds = new Set(tabs.map(t => t.id));

    const outfits = safeArray(this._workingOutfits).map(o => {
      const tabId = tabIds.has(String(o?.tabId ?? "")) ? String(o.tabId) : DEFAULT_TAB_ID;
      return {
        name: String(o?.name ?? ""),
        src: String(o?.src ?? ""),
        height: clampNumber(o?.height, 0),
        tabId,
        tabOptions: tabs.map(t => ({ id: t.id, name: t.name, selected: t.id === tabId }))
      };
    });
    return {
      ...super.getData(options),
      tabs,
      outfits,
      search: this._searchTerm,
      noResults: false
    };
  }

  activateListeners(html) {
    super.activateListeners(html);

    // --------------------------------------------------
    // Outfit previews (thumbnail + click-to-popout)
    // --------------------------------------------------
    const previewTimers = new WeakMap();

    const bindPreviewErrorHandler = (card) => {
      const img = card.querySelector(".lta-om-preview-img");
      const fallback = card.querySelector(".lta-om-preview-fallback");
      if (!img || !fallback) return;
      if (img.dataset.ltaBound) return;
      img.dataset.ltaBound = "1";
      img.addEventListener("error", () => {
        img.style.display = "none";
        fallback.classList.remove("is-hidden");
      });
    };

    const syncPreview = (card, { immediate = false } = {}) => {
      if (!card) return;
      const input = card.querySelector("input[name$='.src']");
      const img = card.querySelector(".lta-om-preview-img");
      const fallback = card.querySelector(".lta-om-preview-fallback");
      if (!input || !img || !fallback) return;

      const update = () => {
        const src = String(input.value ?? "").trim();
        if (!src) {
          try { img.removeAttribute("src"); } catch (err) { /* ignore */ }
          img.style.display = "none";
          fallback.classList.remove("is-hidden");
          return;
        }
        img.style.display = "block";
        fallback.classList.add("is-hidden");
        if (img.getAttribute("src") !== src) img.setAttribute("src", src);
      };

      if (immediate) {
        update();
        return;
      }

      const prev = previewTimers.get(card);
      if (prev) clearTimeout(prev);
      previewTimers.set(card, setTimeout(update, 150));
    };

    // Initial preview state
    html.find(".lta-om-card[data-idx]").each((_, cardEl) => {
      bindPreviewErrorHandler(cardEl);
      syncPreview(cardEl, { immediate: true });
    });

    // Update preview when src changes (debounced; doesn't steal focus)
    html.on("input", ".lta-om-card input[name$='.src']", ev => {
      const card = ev.currentTarget?.closest?.(".lta-om-card[data-idx]");
      if (!card) return;
      bindPreviewErrorHandler(card);
      syncPreview(card);
    });

    // Keep dataset name fresh as you type (so search matches immediately)
    html.on("input", ".lta-om-card input[name$='.name']", ev => {
      const card = ev.currentTarget?.closest?.(".lta-om-card[data-idx]");
      if (card) card.dataset.name = String(ev.currentTarget?.value ?? "");
    });

    // Click preview to open popout
    html.on("click", "[data-action='preview']", ev => {
      ev.preventDefault();
      const card = ev.currentTarget?.closest?.(".lta-om-card[data-idx]");
      if (!card) return;
      const src = String(card.querySelector("input[name$='.src']")?.value ?? "").trim();
      const name = String(card.querySelector("input[name$='.name']")?.value ?? "Outfit").trim() || "Outfit";
      if (!src) return;
      try {
        new ImagePopout(src, { title: name }).render(true);
      } catch (err) {
        console.error(`${MODULE_ID} | failed to open preview`, err);
      }
    });

    const stashOutfits = () => {
      try {
        const outfits = [];
        html.find(".lta-om-card[data-idx]").each((_, card) => {
          const name = String(card.querySelector("input[name$='.name']")?.value ?? "").trim();
          const src = String(card.querySelector("input[name$='.src']")?.value ?? "").trim();
          const height = clampNumber(card.querySelector("input[name$='.height']")?.value, 0);
          const tabId = String(card.querySelector("input[name$='.tabId']")?.value ?? card.dataset?.tab ?? DEFAULT_TAB_ID).trim() || DEFAULT_TAB_ID;
          outfits.push({ name, src, height, tabId });
        });
        this._workingOutfits = outfits;
      } catch (err) {
        // ignore
      }
    };

    const setActiveTabUI = () => {
      const active = this._activeTabId || "all";
      html.find(".lta-om-tab").removeClass("is-active");
      const btn = html.find(`.lta-om-tab[data-tab='${active}']`);
      btn.addClass("is-active");
    };

    const applyFilters = () => {
      const activeTab = this._activeTabId || "all";
      const term = String(this._searchTerm ?? "").trim().toLowerCase();

      let shown = 0;
      html.find(".lta-om-card[data-idx]").each((_, card) => {
        const name = String(card.dataset?.name ?? "").toLowerCase();
        const tab = String(card.dataset?.tab ?? "");
        const matchTab = (activeTab === "all") || (tab === activeTab);
        const matchTerm = !term || name.includes(term);
        const show = matchTab && matchTerm;
        card.classList.toggle("is-hidden", !show);
        if (show) shown++;
      });

      const empty = html.find(".lta-om-empty");
      empty.toggleClass("is-hidden", shown > 0);
    };

    const refreshDatasetFromInputs = () => {
      html.find(".lta-om-card[data-idx]").each((_, card) => {
        const name = String(card.querySelector("input[name$='.name']")?.value ?? "");
        const tabId = String(card.querySelector("input[name$='.tabId']")?.value ?? card.dataset?.tab ?? DEFAULT_TAB_ID);
        card.dataset.name = name;
        card.dataset.tab = tabId;
      });
    };

    // Search (no re-render; keeps focus stable)
    html.on("input", ".lta-om-search-input", ev => {
      this._searchTerm = ev.currentTarget?.value ?? "";
      refreshDatasetFromInputs();
      applyFilters();
    });

    // Tab selection (no re-render)
    html.on("click", "[data-action='selectTab']", ev => {
      ev.preventDefault();
      this._activeTabId = String(ev.currentTarget?.dataset?.tab ?? "all");
      refreshDatasetFromInputs();
      setActiveTabUI();
      applyFilters();
    });

    // Add outfit
    html.on("click", "[data-action='addOutfit']", ev => {
      ev.preventDefault();
      stashOutfits();
      const tabId = (this._activeTabId && this._activeTabId !== "all") ? this._activeTabId : DEFAULT_TAB_ID;
      this._workingOutfits.push({ name: "", src: "", height: 1, tabId });
      this.render(false);
    });

    // Delete outfit
    html.on("click", "[data-action='delete']", ev => {
      ev.preventDefault();
      stashOutfits();
      const card = ev.currentTarget.closest(".lta-om-card[data-idx]");
      const idx = Number(card?.dataset?.idx);
      if (!Number.isInteger(idx)) return;
      this._workingOutfits.splice(idx, 1);
      this.render(false);
    });

    // Browse
    html.on("click", "[data-action='browse']", ev => {
      ev.preventDefault();
      const card = ev.currentTarget.closest(".lta-om-card[data-idx]");
      if (!card) return;
      const input = card.querySelector("input[name$='.src']");
      const picker = new FilePicker({
        type: "imagevideo",
        current: input?.value ?? "",
        callback: (path) => {
          if (input) input.value = path;
        }
      });
      picker.render(true);
    });

    // Move to tab
    html.on("click", "[data-action='move']", ev => {
      ev.preventDefault();
      const card = ev.currentTarget.closest(".lta-om-card[data-idx]");
      if (!card) return;
      card.classList.add("is-moving");
      const sel = card.querySelector("select[data-action='moveSelect']");
      if (sel) {
        try { sel.focus(); } catch (err) { /* ignore */ }
      }
    });

    html.on("change", "select[data-action='moveSelect']", ev => {
      const sel = ev.currentTarget;
      const card = sel.closest(".lta-om-card[data-idx]");
      if (!card) return;
      const tabId = String(sel.value ?? DEFAULT_TAB_ID) || DEFAULT_TAB_ID;
      const hidden = card.querySelector("input[name$='.tabId']");
      if (hidden) hidden.value = tabId;
      card.dataset.tab = tabId;
      card.classList.remove("is-moving");
      refreshDatasetFromInputs();
      applyFilters();
    });

    html.on("blur", "select[data-action='moveSelect']", ev => {
      const card = ev.currentTarget.closest(".lta-om-card[data-idx]");
      if (card) card.classList.remove("is-moving");
    });

    // Create tab
    html.on("click", "[data-action='addTab']", async ev => {
      ev.preventDefault();
      const name = await Dialog.prompt({
        title: "Create Tab",
        label: "Create",
        content: `<form><div class='form-group'><label>Tab Name</label><input type='text' name='name' autofocus></div></form>`,
        callback: (dlgHtml) => String(dlgHtml.find("input[name='name']").val() ?? "").trim()
      }).catch(() => "");

      if (!name) return;
      const id = foundry.utils.randomID?.(8) ?? String(Date.now());
      this._workingTabs = sanitizeTabList([...safeArray(this._workingTabs), { id, name }]);
      this.render(false);
    });

    // Rename tab
    html.on("click", "[data-action='renameTab']", async ev => {
      ev.preventDefault();
      const row = ev.currentTarget.closest(".lta-om-tab-row");
      const tabId = String(row?.dataset?.tabid ?? "");
      if (!tabId) return;
      const cur = safeArray(this._workingTabs).find(t => t.id === tabId);
      const currentName = cur?.name ?? "";
      const name = await Dialog.prompt({
        title: "Rename Tab",
        label: "Rename",
        content: `<form><div class='form-group'><label>Tab Name</label><input type='text' name='name' value='${Handlebars.escapeExpression(String(currentName))}' autofocus></div></form>`,
        callback: (dlgHtml) => String(dlgHtml.find("input[name='name']").val() ?? "").trim()
      }).catch(() => "");

      if (!name) return;
      this._workingTabs = sanitizeTabList(safeArray(this._workingTabs).map(t => t.id === tabId ? { ...t, name } : t));
      this.render(false);
    });

    // Delete tab
    html.on("click", "[data-action='deleteTab']", async ev => {
      ev.preventDefault();
      const row = ev.currentTarget.closest(".lta-om-tab-row");
      const tabId = String(row?.dataset?.tabid ?? "");
      if (!tabId || tabId === DEFAULT_TAB_ID) return;
      const ok = await Dialog.confirm({
        title: "Delete Tab",
        content: `<p>Delete this tab? Any outfits inside it will be moved to <b>Unsorted</b>.</p>`
      }).catch(() => false);
      if (!ok) return;

      this._workingTabs = sanitizeTabList(safeArray(this._workingTabs).filter(t => t.id !== tabId));
      this._workingOutfits = safeArray(this._workingOutfits).map(o => (o?.tabId === tabId) ? { ...o, tabId: DEFAULT_TAB_ID } : o);
      if (this._activeTabId === tabId) this._activeTabId = "all";
      this.render(false);
    });

    
    // Make Item (generate world Equipment item named after the outfit)
    html.on("click", "[data-action='makeItem']", async ev => {
      ev.preventDefault();
      const card = ev.currentTarget?.closest?.(".lta-om-card[data-idx]");
      if (!card) return;
      const name = String(card.querySelector("input[name$='.name']")?.value ?? "").trim();
      if (!name) {
        ui.notifications?.warn?.("Give the outfit a name first.");
        return;
      }

      try {
        const existing = game.items?.find?.(i => i?.name === name) ?? null;
        if (existing) {
          existing.sheet?.render?.(true);
          ui.notifications?.info?.("Item already exists — opening it.");
          return;
        }

        const types = game.system?.documentTypes?.Item ?? [];
        const itemType = (Array.isArray(types) && types.includes("equipment")) ? "equipment" : ((Array.isArray(types) && types.includes("loot")) ? "loot" : (types?.[0] ?? "loot"));
        const defaultImg = String(game.settings.get(MODULE_ID, "generatedItemImage") ?? "").trim() || "icons/svg/item-bag.svg";

        const data = { name, type: itemType, img: defaultImg };
        const created = await Item.create(data, { renderSheet: true });
        if (created) ui.notifications?.info?.("Created item: " + name);
      } catch (err) {
        console.error(`${MODULE_ID} | failed to create item from outfit`, err);
        ui.notifications?.error?.("Failed to create item. See console for details.");
      }
    });

html.on("click", "[data-action='close']", ev => {
      ev.preventDefault();
      this.close();
    });

    // Initial UI state
    setActiveTabUI();
    refreshDatasetFromInputs();
    applyFilters();
  }

  async close(options = {}) {
    const result = await super.close(options);
    OutfitManagerApp._instance = null;
    return result;
  }

  async _updateObject(event, formData) {
    const expanded = foundry.utils.expandObject(formData);
    const outfitsObj = expanded.outfits ?? {};
    const outfits = Object.values(outfitsObj).map(o => ({
      name: String(o?.name ?? "").trim(),
      src: String(o?.src ?? "").trim(),
      height: clampNumber(o?.height, 0),
      tabId: String(o?.tabId ?? DEFAULT_TAB_ID).trim() || DEFAULT_TAB_ID
    }));

    await setOutfitTabs(this._workingTabs);
    await setOutfits(outfits, { syncActors: true });
  }
}

// -----------------------------
// Init / Hooks
// -----------------------------


// ---------------------------------------------------------------------------
// Scene Controls: Token toolbar button (Pokedex/TOTM-style) to open Outfit Manager
// ---------------------------------------------------------------------------
Hooks.on("getSceneControlButtons", controls => {
  try {
    // Outfit definitions are world-scope; keep the editor GM-only.
    if (!game.user?.isGM) return;

    // Foundry sometimes passes controls as an Array; v13 often provides a keyed object.
    const tokenControls = Array.isArray(controls)
      ? controls.find(c => c?.name === "tokens")
      : controls?.tokens;

    if (!tokenControls) return;

    // v13 can represent tools as an object map; older patterns may use an Array.
    const tools = tokenControls.tools ?? tokenControls?.tool ?? tokenControls;
    const key = "christhedmOutfitManager";

    // Prevent duplicate tools if the hook fires more than once.
    if (Array.isArray(tokenControls.tools)) {
      if (tokenControls.tools.some(t => t?.name === key)) return;
      tokenControls.tools.push({
        name: key,
        title: "Outfit Manager",
        icon: "fas fa-user-tie",
        visible: true,
        onClick: () => {
          try { OutfitManagerApp.open(); } catch (err) { console.error("🧥 LTA | Failed to open Outfit Manager:", err); }
        }
      });
    } else {
      tokenControls.tools = tokenControls.tools ?? {};
      if (tokenControls.tools[key]) return;

      tokenControls.tools[key] = {
        name: key,
        title: "Outfit Manager",
        icon: "fas fa-user-tie",
        toggle: false,
        visible: true,
        onClick: () => {
          try { OutfitManagerApp.open(); } catch (err) { console.error("🧥 LTA | Failed to open Outfit Manager:", err); }
        }
      };
    }
  } catch (err) {
    console.error("🧥 LTA | getSceneControlButtons hook failed:", err);
  }
});


Hooks.once("init", async () => {
  await loadTemplates([`modules/${MODULE_ID}/templates/layer-manager.hbs`, `modules/${MODULE_ID}/templates/outfit-manager.hbs`]);

  // World setting: Outfit definitions
  game.settings.register(MODULE_ID, "outfits", {
    name: "Layered Token Art: Outfits",
    hint: "Defines reusable outfit layers (name, image path, height) used for automatic equip/unequip syncing.",
    scope: "world",
    config: false,
    type: Object,
    default: []
  });

  // World setting: Outfit tabs (categories)
  game.settings.register(MODULE_ID, "outfitTabs", {
    name: "Layered Token Art: Outfit Tabs",
    hint: "Defines Outfit Manager tabs used to categorize outfits.",
    scope: "world",
    config: false,
    type: Object,
    default: [{ id: DEFAULT_TAB_ID, name: "Unsorted" }]
  });

  // Module setting: Default image for generated Outfit items
  game.settings.register(MODULE_ID, "generatedItemImage", {
    name: "Layered Token Art: Generated Outfit Item Image",
    hint: "Default image used when creating a world Equipment item from an Outfit (Outfit Manager → hammer icon).",
    scope: "world",
    config: true,
    type: String,
    default: "icons/svg/item-bag.svg",
    filePicker: "image"
  });


  // Hotkey: Open Outfit Manager (default: G)
  game.keybindings.register(MODULE_ID, "openOutfitManager", {
    name: "Open Outfit Manager",
    hint: "Open the Outfit Manager to create and edit reusable outfit layers.",
    editable: [{ key: "KeyG" }],
    onDown: () => {
      try {
        if (!game.user?.isGM) {
          ui.notifications?.warn?.("Only a GM can edit Outfit definitions.");
          return true;
        }
        OutfitManagerApp.open();
      } catch (err) {
        console.error(`${MODULE_ID} | failed to open Outfit Manager`, err);
      }
      return true;
    },
    restricted: true
  });

});

Hooks.once("ready", () => {
  patchTokenRendering();

  Hooks.on("renderTokenConfig", injectTokenConfig);
  Hooks.on("renderPrototypeTokenConfig", injectTokenConfig);

  // Auto-sync outfit layers based on equipped items
  Hooks.on("updateItem", (item, changes, options) => {
    if (options?.ltaOutfitSync) return;
    if (!changesAffectEquipState(changes)) return;
    const actor = item?.parent;
    if (!actor) return;
    scheduleOutfitSync(actor);
  });

  Hooks.on("createItem", (item, options) => {
    if (options?.ltaOutfitSync) return;
    const actor = item?.parent;
    if (!actor) return;
    scheduleOutfitSync(actor);
  });

  Hooks.on("deleteItem", (item, options) => {
    if (options?.ltaOutfitSync) return;
    const actor = item?.parent;
    if (!actor) return;
    scheduleOutfitSync(actor);
  });

  // On world ready, run an initial sync so already-equipped items apply immediately.
  try {
    for (const a of game.actors ?? []) scheduleOutfitSync(a);
  } catch (err) { /* ignore */ }


  // Apply when our flags change (robust to expanded/flattened change objects).
  Hooks.on("updateToken", async (doc, changes) => {
    if (!changesAffectLTA(changes)) return;
    await applyLayersToTokenDocument(doc);
  });

  // Ensure newly created tokens get their layers immediately after draw.
  Hooks.on("createToken", (doc) => {
    // The Placeable may not exist until the canvas has processed creation.
    setTimeout(() => applyLayersToTokenDocument(doc), 0);
  });

  // Keep transforms in sync during standard refresh cycles (covers some edge cases).
  Hooks.on("refreshToken", (token) => {
    try { syncLayerTransforms(token); } catch (err) { /* ignore */ }
  });
});

Hooks.on("canvasReady", () => {
  // Token objectClass can be replaced by other modules; patch again once the canvas is live.
  patchTokenRendering();

  // Apply layers for tokens already on the canvas.
  try {
    const toks = canvas?.tokens?.placeables ?? [];
    for (const t of toks) {
      if (!t?.document?.getFlag?.(MODULE_ID, "enabled")) continue;
      // Fire and forget; textures are cached.
      rebuildLayerMeshes(t);
    }
  } catch (err) {
    // ignore
  }
});
