(function () {
  "use strict";

  const state = {
    categories: [],
    pendingSuggestions: [],
    selectedId: null,
    dirty: false,
    formDirty: false,
    publishedCategories: [],
    registryVersion: "",
    staged: null,
    stageConflict: false,
    busy: false,
    loading: false
  };

  const stageStorageKey = "babel.templates-lab.staged-templates.v1";

  const categoryPrefixes = {
    "Word Accuracy": "word_accuracy",
    "Timestamp Accuracy": "timestamp_accuracy",
    "Punctuation & Formatting": "punctuation_formatting",
    "Tags & Emphasis": "tags_emphasis",
    "Segmentation": "segmentation"
  };

  const cyrillicToLatin = {
    а: "a", б: "b", в: "v", г: "g", д: "d", е: "e", ё: "yo", ж: "zh", з: "z", и: "i", й: "y",
    к: "k", л: "l", м: "m", н: "n", о: "o", п: "p", р: "r", с: "s", т: "t", у: "u", ф: "f",
    х: "kh", ц: "ts", ч: "ch", ш: "sh", щ: "shch", ъ: "", ы: "y", ь: "", э: "e", ю: "yu", я: "ya"
  };

  const els = {};
  for (const id of [
    "registryVersion", "status", "saveDraftBtn", "stageDraftBtn", "templateStageState", "discardDraftBtn", "refreshBtn",
    "csvFile", "csvIgnoreHeader", "csvOverwriteRegistry", "importBtn", "exportBtn", "templateList", "pendingSuggestions",
    "categoryFilter", "searchInput", "newTemplateBtn", "editorTitle",
    "createForm", "createCategory", "createName", "createIdPreview", "createDescription", "createReportTexts",
    "createAddVariantBtn", "createResetBtn",
    "editForm", "editId", "editCategory", "editPriority", "editName", "editDescription", "editReportTexts",
    "editAddVariantBtn", "editEnabled", "editDeleteBtn", "editCancelBtn"
  ]) {
    els[id] = document.getElementById(id);
  }

  function setStatus(message, isError) {
    els.status.textContent = message;
    els.status.classList.toggle("error", !!isError);
  }

  function escapeHtml(value) {
    return String(value ?? "").replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
  }

  // Mirrors the server's template-admin id generation so the preview matches the saved id.
  function transliterateChar(char) {
    if (/[a-z0-9]/.test(char)) return char;
    if (Object.hasOwn(cyrillicToLatin, char)) return cyrillicToLatin[char];
    if (/[\s.,/#!$%^&*;:{}=\-`~()"'?<>@[\]+\\|]/.test(char)) return "_";
    return "u" + char.codePointAt(0).toString(16);
  }

  function templateId(category, name) {
    const prefix = categoryPrefixes[category];
    const slug = Array.from(name.trim().toLowerCase(), transliterateChar).join("")
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "");
    return prefix && slug ? prefix + "." + slug : "";
  }

  function buildIdPreview() {
    els.createIdPreview.value = templateId(els.createCategory.value, els.createName.value);
  }

  function createVariantRow(value) {
    const row = document.createElement("div");
    row.className = "variant-item";
    const head = document.createElement("div");
    head.className = "variant-item-head";
    const removeBtn = document.createElement("button");
    removeBtn.type = "button";
    removeBtn.className = "secondary variant-remove";
    removeBtn.textContent = "Remove";
    const textarea = document.createElement("textarea");
    textarea.rows = 3;
    textarea.value = value;
    textarea.placeholder = "User-facing template text";
    head.append(document.createElement("span"), removeBtn);
    row.append(head, textarea);
    return row;
  }

  function renumberVariantRows(container) {
    container.querySelectorAll(".variant-item-head span").forEach((label, index) => {
      label.textContent = "Variant " + (index + 1);
    });
  }

  function renderVariantList(container, values) {
    container.replaceChildren(...(values.length ? values : [""]).map(createVariantRow));
    renumberVariantRows(container);
  }

  function collectVariantTexts(container) {
    const values = Array.from(container.querySelectorAll("textarea"), (textarea) => textarea.value.trim()).filter(Boolean);
    if (!values.length) {
      throw new Error("Template text variants must include at least one non-empty variant.");
    }
    return values;
  }

  function cloneCategories(categories) {
    return categories.map((group) => ({
      category: group.category,
      fileVersion: group.fileVersion,
      defaultText: group.defaultText,
      templates: group.templates.map((template) => ({
        id: template.id,
        title: template.title,
        description: template.description,
        reportTexts: Array.isArray(template.reportTexts) ? template.reportTexts.map(String) : [],
        priority: template.priority,
        enabled: !!template.enabled
      }))
    }));
  }

  function compareTemplates(left, right) {
    if (left.priority !== right.priority) {
      return right.priority - left.priority;
    }
    return String(left.id).localeCompare(String(right.id));
  }

  function sortDraftTemplates() {
    state.categories.forEach((group) => {
      group.templates.sort(compareTemplates);
    });
  }

  function getTemplateById(id, categories = state.categories) {
    if (!id) {
      return null;
    }
    for (const group of categories) {
      const template = group.templates.find((item) => item.id === id);
      if (template) {
        return { group, template };
      }
    }
    return null;
  }

  function findGroup(categories, category) {
    const group = categories.find((item) => item.category === category);
    if (!group) {
      throw new Error("Unknown category: " + category);
    }
    return group;
  }

  function appendTemplate(group, id, title, description, reportTexts) {
    const priority = group.templates.length ? Math.min(...group.templates.map((template) => Number(template.priority))) - 1 : 100;
    const template = { id, title, description, reportTexts, priority, enabled: true };
    group.templates.push(template);
    return template;
  }

  function removeTemplate(group, id) {
    group.templates = group.templates.filter((template) => template.id !== id);
  }

  function updateDraftControls() {
    const unavailable = state.busy || state.loading;
    const unstaged = state.dirty || state.formDirty;
    els.saveDraftBtn.disabled = unavailable || !state.staged || unstaged || state.stageConflict;
    els.saveDraftBtn.textContent = state.busy ? "Publishing…" : "Publish staged templates";
    els.discardDraftBtn.disabled = unavailable || !unstaged;
    els.stageDraftBtn.disabled = unavailable || !unstaged;
    els.refreshBtn.disabled = unavailable;
    els.importBtn.disabled = unavailable;
    els.newTemplateBtn.disabled = unavailable;
    els.createForm.inert = unavailable;
    els.editForm.inert = unavailable;
    const [stageState, label] = state.stageConflict ? ["conflict", "Published version changed · reload to resolve"]
      : state.formDirty ? ["draft", "Temporary template edits · not staged"]
        : state.dirty ? ["draft", "Temporary changes · not staged"]
          : state.staged ? ["staged", "Staged in this browser · ready to publish"]
            : ["published", "Published templates"];
    els.templateStageState.textContent = label;
    els.templateStageState.dataset.state = stageState;
  }

  // Every change to state.categories ends here; workspace.js listens to refresh its classifier preview.
  function draftChanged() {
    els.registryVersion.textContent = state.categories.reduce((total, group) => total + group.templates.length, 0) + " templates";
    window.dispatchEvent(new Event("templates-lab-draft-change"));
  }

  function markDirty() {
    state.dirty = true;
    updateDraftControls();
    draftChanged();
  }

  function clearDirty() {
    state.dirty = false;
    updateDraftControls();
  }

  function syncDirtyWithPendingSuggestions() {
    if (state.pendingSuggestions.length) markDirty();
    else clearDirty();
  }

  function markFormDirty() {
    state.formDirty = true;
    updateDraftControls();
  }

  function setCreateMode() {
    state.formDirty = false;
    state.selectedId = null;
    els.editorTitle.textContent = "Create Template";
    els.createForm.hidden = false;
    els.editForm.hidden = true;
    renderList();
    updateDraftControls();
  }

  function setEditMode(category, template) {
    state.formDirty = false;
    state.selectedId = template.id;
    els.editorTitle.textContent = "Edit Template";
    els.createForm.hidden = true;
    els.editForm.hidden = false;
    els.editId.value = template.id;
    els.editCategory.value = category;
    els.editPriority.value = String(template.priority);
    els.editName.value = template.title;
    els.editDescription.value = template.description;
    renderVariantList(els.editReportTexts, template.reportTexts);
    els.editEnabled.checked = !!template.enabled;
    renderList();
    updateDraftControls();
  }

  /** Re-renders the editor for the current selection, falling back to create mode when it disappeared. */
  function showSelected() {
    const selected = getTemplateById(state.selectedId);
    if (selected) setEditMode(selected.group.category, selected.template);
    else setCreateMode();
  }

  function resetCreateForm() {
    state.formDirty = false;
    els.createForm.reset();
    if (els.createCategory.options.length) {
      els.createCategory.selectedIndex = 0;
    }
    buildIdPreview();
    renderVariantList(els.createReportTexts, [""]);
    updateDraftControls();
  }

  function setOptions(select, html) {
    const value = select.value;
    select.innerHTML = html;
    if (Array.from(select.options).some((option) => option.value === value)) {
      select.value = value;
    }
  }

  function renderCategoryOptions() {
    const options = state.categories
      .map((group) => '<option value="' + escapeHtml(group.category) + '">' + escapeHtml(group.category) + "</option>")
      .join("");
    setOptions(els.categoryFilter, '<option value="__all__">All Categories</option>' + options);
    setOptions(els.createCategory, options);
    setOptions(els.editCategory, options);
    buildIdPreview();
  }

  function renderList() {
    const category = els.categoryFilter.value;
    const search = els.searchInput.value.trim().toLowerCase();
    const visible = state.categories
      .filter((group) => !category || category === "__all__" || group.category === category)
      .flatMap((group) => group.templates.map((template) => ({ ...template, category: group.category })))
      .filter((template) => !search || [
        template.title,
        template.id,
        template.description,
        template.reportTexts.join(" "),
        template.category
      ].join(" ").toLowerCase().includes(search));
    if (!visible.length) {
      els.templateList.innerHTML = '<div class="empty-state">No templates match the current filters.</div>';
      return;
    }

    els.templateList.innerHTML = visible
      .map((template) => {
        const isActive = template.id === state.selectedId;
        return [
          '<article class="list-item' + (isActive ? " active" : "") + '" data-id="' + escapeHtml(template.id) + '" role="button" tabindex="0" aria-pressed="' + isActive + '" aria-label="Edit template: ' + escapeHtml(template.title) + '">',
          '<div class="list-item-head">',
          '<div class="list-item-title">' + escapeHtml(template.title) + "</div>",
          '<span class="pill ' + (template.enabled ? "enabled" : "disabled") + '">',
          template.enabled ? "Enabled" : "Disabled",
          "</span>",
          "</div>",
          '<div class="list-item-meta">' + escapeHtml(template.category) + " | " + escapeHtml(template.id) + "</div>",
          '<div class="list-item-desc">' + escapeHtml(template.description) + "</div>",
          "</article>"
        ].join("");
      })
      .join("");
  }

  function renderPendingSuggestions() {
    if (!state.pendingSuggestions.length) {
      els.pendingSuggestions.innerHTML =
        '<div class="empty-state">No approved reviewer suggestions are waiting in the queue.</div>';
      return;
    }

    els.pendingSuggestions.innerHTML = state.pendingSuggestions
      .map(({ queueId, proposal }) => {
        const preview = proposal.reportTexts.slice(0, 2).join(" | ");
        return [
          '<article class="pending-item" data-queue-id="' + escapeHtml(queueId) + '">',
          '<div class="pending-item-head">',
          "<div>",
          '<div class="pending-item-title">' + escapeHtml(proposal.title || queueId) + "</div>",
          '<div class="pending-item-meta">' + escapeHtml((proposal.category || "Unknown") + " | " + proposal.operation) + "</div>",
          "</div>",
          "<span>Pending publication</span>",
          "</div>",
          '<div class="pending-item-desc">' + escapeHtml(proposal.description) + "</div>",
          '<div class="pending-item-reason">' + escapeHtml(proposal.reason) + "</div>",
          preview ? '<div class="pending-item-reason"><strong>Texts:</strong> ' + escapeHtml(preview) + "</div>" : "",
          "</article>"
        ].join("");
      })
      .join("");
  }

  /** GETs `path`, or sends `body` as JSON (POST unless `method` says otherwise); resolves with the JSON payload or throws the server's error with its status. */
  async function request(path, body, method = body === undefined ? "GET" : "POST") {
    const response = await fetch(path, body === undefined ? { method } : {
      method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body)
    });
    const text = await response.text();
    let payload = null;
    if (text) {
      try {
        payload = JSON.parse(text);
      } catch (_) {
        throw new Error("Server returned non-JSON: " + text.slice(0, 220));
      }
    }
    if (!response.ok) {
      const error = new Error(payload?.error || "HTTP " + response.status);
      error.status = response.status;
      throw error;
    }
    return payload;
  }

  function renderDraft() {
    sortDraftTemplates();
    els.registryVersion.title = state.registryVersion;
    renderCategoryOptions();
    renderPendingSuggestions();
    if (!state.selectedId) resetCreateForm();
    showSelected();
    draftChanged();
  }

  function readStage() {
    const raw = window.localStorage.getItem(stageStorageKey);
    if (!raw) return null;
    let saved = null;
    try {
      saved = JSON.parse(raw);
    } catch (_) {
      // A truncated or hand-edited stage is reported like any other unrestorable stage below.
    }
    if (!saved || saved.schemaVersion !== 1 || typeof saved.registryVersion !== "string" || !Array.isArray(saved.categories) || !saved.categories.length || saved.categories.some((group) => !group || typeof group.category !== "string" || !Number.isInteger(group.fileVersion) || !Array.isArray(group.templates))) {
      throw new Error("The saved template stage could not be restored. Reload published templates to start again.");
    }
    return { ...saved, categories: cloneCategories(saved.categories) };
  }

  function revisionsMatch(staged, published) {
    return staged.registryVersion === state.registryVersion &&
      staged.categories.length === published.length &&
      staged.categories.every((group) => published.some((live) => live.category === group.category && live.fileVersion === group.fileVersion));
  }

  function stageDraft() {
    if (state.busy || state.loading) return;
    applyVisibleForm();
    if (!state.dirty) return;
    const staged = {
      schemaVersion: 1,
      registryVersion: state.staged ? state.staged.registryVersion : state.registryVersion,
      categories: cloneCategories(state.categories),
      savedAt: new Date().toISOString()
    };
    // Keep the old base revision on conflicts: staging must never silently rebase a publish.
    window.localStorage.setItem(stageStorageKey, JSON.stringify(staged));
    state.staged = staged;
    clearDirty();
    setStatus(state.stageConflict
      ? "Saved your stage in this browser. Published templates have changed; export your draft before reloading published templates to resolve the conflict."
      : "Templates staged in this browser. Use them for iteration, then publish when ready.", state.stageConflict);
    draftChanged();
  }

  async function refreshTemplates({ force = false, restoreStage = false } = {}) {
    if (state.loading || (state.busy && !force)) return;
    if ((state.dirty || state.formDirty || state.staged) && !force && !restoreStage) {
      if (!window.confirm("Discard temporary edits and the locally staged templates, then load the published version? Export your draft first if you want to keep a copy.")) return;
    }

    state.loading = true;
    updateDraftControls();
    setStatus("Loading templates…", false);
    try {
      const payload = await request("/api/templates-lab/templates");
      state.categories = cloneCategories(payload.categories);
      state.publishedCategories = cloneCategories(payload.categories);
      state.registryVersion = payload.registryVersion;
      state.pendingSuggestions = payload.pendingSuggestions;
      state.staged = null;
      state.stageConflict = false;
      state.formDirty = false;
      syncDirtyWithPendingSuggestions();
      let restoreError = null;
      if (restoreStage) {
        try {
          state.staged = readStage();
        } catch (error) {
          restoreError = error;
        }
        if (state.staged) {
          state.stageConflict = !revisionsMatch(state.staged, state.publishedCategories);
          state.categories = cloneCategories(state.staged.categories);
          clearDirty();
        }
      } else {
        try {
          window.localStorage.removeItem(stageStorageKey);
        } catch (_) {
          restoreError = new Error("Published templates loaded, but this browser could not clear the previous local stage.");
        }
      }
      renderDraft();
      setStatus(restoreError ? restoreError.message
        : state.stageConflict ? "Your staged templates are restored for iteration, but the published version has changed. Export your draft before reloading published templates to resolve the conflict."
          : state.staged ? "Restored your staged templates. They are local to this browser until you publish."
            : state.pendingSuggestions.length ? "Published templates loaded with approved suggestions in the temporary draft. Stage them before publishing."
              : "Published templates loaded. Changes stay temporary until you stage them.", !!restoreError || state.stageConflict);
    } finally {
      state.loading = false;
      updateDraftControls();
    }
  }

  function assertNonEmpty(value, field) {
    const trimmed = value.trim();
    if (!trimmed) {
      throw new Error(field + " is required.");
    }
    return trimmed;
  }

  function addTemplateToDraft() {
    const category = assertNonEmpty(els.createCategory.value, "Category");
    const name = assertNonEmpty(els.createName.value, "Name");
    const description = assertNonEmpty(els.createDescription.value, "Error description");
    const reportTexts = collectVariantTexts(els.createReportTexts);
    const id = assertNonEmpty(els.createIdPreview.value, "Generated ID");
    if (getTemplateById(id)) {
      throw new Error("Template id already exists in the draft: " + id);
    }

    const created = appendTemplate(findGroup(state.categories, category), id, name, description, reportTexts);
    sortDraftTemplates();
    markDirty();
    setEditMode(category, created);
    setStatus("Added template " + id + " to the draft.", false);
  }

  function applyEditToDraft() {
    const id = assertNonEmpty(els.editId.value, "Template id");
    const found = getTemplateById(id);
    if (!found) {
      throw new Error("Template not found in draft: " + id);
    }

    const nextCategory = assertNonEmpty(els.editCategory.value, "Category");
    const nextGroup = findGroup(state.categories, nextCategory);
    Object.assign(found.template, {
      title: assertNonEmpty(els.editName.value, "Name"),
      description: assertNonEmpty(els.editDescription.value, "Error description"),
      reportTexts: collectVariantTexts(els.editReportTexts),
      enabled: els.editEnabled.checked
    });

    const moved = found.group !== nextGroup;
    if (moved) {
      removeTemplate(found.group, id);
      nextGroup.templates.push(found.template);
    }

    sortDraftTemplates();
    markDirty();
    setEditMode(nextCategory, found.template);
    setStatus(moved ? "Moved " + id + " to " + nextCategory + " in the draft." : "Updated draft for " + id + ".", false);
  }

  function deleteSelectedTemplate() {
    const id = els.editId.value;
    const found = getTemplateById(id);
    if (!found) {
      setStatus("Template not found in draft.", true);
      return;
    }

    if (!window.confirm('Remove template "' + found.template.title + '" from the draft? The deletion takes effect for everyone after you stage and publish.')) {
      return;
    }

    removeTemplate(found.group, id);
    markDirty();
    resetCreateForm();
    setCreateMode();
    setStatus("Removed template " + id + " from the temporary draft. Stage and publish to make this change live.", false);
  }

  function parseCsv(text) {
    const rows = [];
    let row = [];
    let cell = "";
    let inQuotes = false;

    for (let index = 0; index < text.length; index += 1) {
      const char = text[index];

      if (inQuotes) {
        if (char === '"' && text[index + 1] === '"') {
          cell += '"';
          index += 1;
        } else if (char === '"') {
          inQuotes = false;
        } else {
          cell += char;
        }
      } else if (char === '"') {
        inQuotes = true;
      } else if (char === ",") {
        row.push(cell);
        cell = "";
      } else if (char === "\n") {
        row.push(cell);
        rows.push(row);
        row = [];
        cell = "";
      } else if (char !== "\r") {
        cell += char;
      }
    }

    if (inQuotes) {
      throw new Error("CSV contains an unclosed quoted field.");
    }
    if (cell.length > 0 || row.length > 0) {
      row.push(cell);
      rows.push(row);
    }
    return rows;
  }

  function escapeCsvCell(text) {
    return /[",\r\n]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text;
  }

  function exportCsv() {
    const templates = state.categories.flatMap((group) => group.templates.map((template) => [
      group.category,
      template.title,
      template.description,
      template.reportTexts.map((value) => value.trim()).filter(Boolean)
    ]));
    const maxVariants = Math.max(1, ...templates.map(([, , , variants]) => variants.length));
    const rows = [
      ["category", "name", "error description", ...Array.from({ length: maxVariants }, (_, index) => "template text " + (index + 1))],
      ...templates.map(([category, title, description, variants]) => [
        category,
        title,
        description,
        ...variants,
        ...Array(maxVariants - variants.length).fill("")
      ])
    ];
    const blob = new Blob([rows.map((row) => row.map(escapeCsvCell).join(",")).join("\r\n")], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const pad = (value) => String(value).padStart(2, "0");
    const now = new Date();
    const link = document.createElement("a");
    link.href = url;
    link.download = "templates-lab-" + now.getFullYear() + pad(now.getMonth() + 1) + pad(now.getDate()) + "-" +
      pad(now.getHours()) + pad(now.getMinutes()) + pad(now.getSeconds()) + ".csv";
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);

    setStatus("Exported " + templates.length + " templates to CSV from the current draft.", false);
  }

  async function onImportClick() {
    const file = els.csvFile.files[0];
    if (!file) {
      setStatus("Choose a CSV file first.", true);
      return;
    }

    const overwriteRegistry = els.csvOverwriteRegistry.checked;
    if (overwriteRegistry && !window.confirm("Replace the current draft with templates from this CSV? Categories missing from the CSV will become empty after publication.")) {
      return;
    }

    setStatus("Importing CSV into the draft...", false);
    const rows = parseCsv(await file.text());
    if (!rows.length) {
      throw new Error("CSV is empty.");
    }

    if (!els.csvIgnoreHeader.checked) {
      const expectedHeaders = ["category", "name", "error description"];
      const headers = rows[0].map((value) => value.trim().toLowerCase().replace(/\s+/g, " "));
      if (headers.length < expectedHeaders.length + 1) {
        throw new Error("CSV header must include category,name,error description and at least one template text column.");
      }
      if (expectedHeaders.some((value, index) => headers[index] !== value)) {
        throw new Error("CSV header must start with: " + expectedHeaders.join(", "));
      }
      if (headers.slice(expectedHeaders.length).find((value, index) => value !== "template text " + (index + 1))) {
        throw new Error("Template text headers must be named in order: template text 1, template text 2, ...");
      }
    }

    const nextCategories = overwriteRegistry
      ? state.categories.map((group) => ({ ...group, templates: [] }))
      : cloneCategories(state.categories);
    let created = 0;
    let updated = 0;

    // Row 1 is either the validated header or the ignored first line.
    for (let index = 1; index < rows.length; index += 1) {
      const row = rows[index];
      const label = "CSV row " + (index + 1);
      if (!row.some((value) => value.trim())) {
        continue;
      }
      if (row.length < 4) {
        throw new Error(label + " must have at least 4 columns.");
      }

      const category = assertNonEmpty(row[0], label + " category");
      const name = assertNonEmpty(row[1], label + " name");
      const description = assertNonEmpty(row[2], label + " error description");
      const reportTexts = row.slice(3).map((value) => value.trim()).filter(Boolean);
      if (!reportTexts.length) {
        throw new Error(label + " must include at least one non-empty template text.");
      }
      if (!categoryPrefixes[category]) {
        throw new Error(label + " has unknown category: " + category);
      }
      const id = templateId(category, name);
      if (!id) {
        throw new Error(label + " name does not produce a usable template id.");
      }

      const found = getTemplateById(id, nextCategories);
      if (found) {
        Object.assign(found.template, { title: name, description, reportTexts });
        updated += 1;
      } else {
        appendTemplate(findGroup(nextCategories, category), id, name, description, reportTexts);
        created += 1;
      }
    }

    state.categories = nextCategories;
    sortDraftTemplates();
    markDirty();
    if (state.selectedId) showSelected();
    else renderList();
    setStatus(
      "CSV import applied to draft. Created " + created + ", updated " + updated +
        (overwriteRegistry ? ". The draft now mirrors the imported CSV." : "."),
      false
    );
    els.csvFile.value = "";
  }

  async function saveDraft() {
    if (state.busy || state.loading) return;
    if (!state.staged || state.dirty || state.formDirty) {
      setStatus("Stage your current template changes before publishing.", true);
      return;
    }
    if (state.stageConflict) {
      setStatus("Published templates have changed. Export your draft, then reload the published version before publishing new changes.", true);
      return;
    }

    state.busy = true;
    updateDraftControls();
    setStatus("Publishing staged templates…", false);
    try {
      // Submit the saved snapshot with its original file versions, never a newer working draft.
      const { touchedCategories, clearedPendingCount } = await request("/api/templates-lab/save", { categories: cloneCategories(state.staged.categories) });
      state.staged = null;
      try { window.localStorage.removeItem(stageStorageKey); } catch (_) { /* The live publish succeeded. */ }
      await refreshTemplates({ force: true });
      const cleared = clearedPendingCount ? " Cleared " + clearedPendingCount + " pending suggestions." : "";
      setStatus(touchedCategories.length
        ? "Templates published for everyone. Updated " + touchedCategories.join(", ") + "." + cleared
        : clearedPendingCount ? "Published templates are current." + cleared
          : "Your staged templates already match the published version.", false);
    } catch (error) {
      if (error.status !== 409) throw error;
      state.stageConflict = true;
      setStatus("Publication stopped because the published templates changed. Your local stage is safe. Export the draft, then reload published templates to resolve the conflict.", true);
    } finally {
      state.busy = false;
      updateDraftControls();
    }
  }

  function discardDraft() {
    if (state.busy || state.loading) return;
    if (!state.dirty && !state.formDirty) {
      setStatus("No temporary changes to reset.", false);
      return;
    }
    state.categories = cloneCategories(state.staged ? state.staged.categories : state.publishedCategories);
    state.formDirty = false;
    if (state.staged) clearDirty();
    else syncDirtyWithPendingSuggestions();
    renderDraft();
    setStatus(state.staged ? "Temporary changes reset to your staged templates." : "Temporary changes reset to the loaded published templates and any approved suggestions.", false);
  }

  function applyVisibleForm() {
    if (!state.formDirty) return;
    if (state.selectedId) applyEditToDraft();
    else addTemplateToDraft();
  }

  function preserveFormBeforeNavigation() {
    if (state.busy || state.loading) return false;
    try {
      applyVisibleForm();
      return true;
    } catch (error) {
      setStatus(error.message + " Finish this template, or use Reset changes to discard it before switching.", true);
      return false;
    }
  }

  function onListClick(event) {
    const target = event.target.closest(".list-item");
    if (!target) return;
    const id = target.getAttribute("data-id");
    if (id === state.selectedId || !preserveFormBeforeNavigation()) return;
    // Look the template up after applying the form: an applied edit may have moved it to another group.
    const found = getTemplateById(id);
    setEditMode(found.group.category, found.template);
    if (event.type === "keydown") {
      els.templateList.querySelector('.list-item[data-id="' + CSS.escape(id) + '"]').focus({ preventScroll: true });
    }
  }

  function onVariantListClick(event) {
    const button = event.target.closest(".variant-remove");
    if (!button) return;
    const container = event.currentTarget;
    if (container.querySelectorAll(".variant-item").length <= 1) {
      setStatus("At least one template text variant is required.", true);
      return;
    }
    button.closest(".variant-item").remove();
    renumberVariantRows(container);
    markFormDirty();
  }

  function handleError(error) {
    setStatus(error instanceof Error ? error.message : String(error), true);
  }

  /** Wraps a sync or async event handler so any failure is shown in the status line. */
  function guarded(action) {
    return function (event) {
      try {
        Promise.resolve(action(event)).catch(handleError);
      } catch (error) {
        handleError(error);
      }
    };
  }

  els.saveDraftBtn.addEventListener("click", guarded(saveDraft));
  els.stageDraftBtn.addEventListener("click", guarded(stageDraft));
  els.discardDraftBtn.addEventListener("click", guarded(discardDraft));
  els.refreshBtn.addEventListener("click", guarded(() => refreshTemplates()));
  els.importBtn.addEventListener("click", guarded(onImportClick));
  els.exportBtn.addEventListener("click", guarded(exportCsv));
  els.categoryFilter.addEventListener("change", renderList);
  els.searchInput.addEventListener("input", renderList);
  els.newTemplateBtn.addEventListener("click", function () {
    if (!preserveFormBeforeNavigation()) return;
    resetCreateForm();
    setCreateMode();
  });
  els.createName.addEventListener("input", buildIdPreview);
  els.createCategory.addEventListener("change", buildIdPreview);
  els.createResetBtn.addEventListener("click", resetCreateForm);
  els.createForm.addEventListener("submit", guarded((event) => {
    event.preventDefault();
    addTemplateToDraft();
  }));
  els.editForm.addEventListener("submit", guarded((event) => {
    event.preventDefault();
    applyEditToDraft();
  }));
  els.editDeleteBtn.addEventListener("click", deleteSelectedTemplate);
  els.editCancelBtn.addEventListener("click", function () {
    if (state.busy || state.loading) return;
    if (state.formDirty && !window.confirm("Discard the unapplied edits to this template? Changes already applied to your draft will be kept.")) return;
    showSelected();
    setStatus("Template form reset to the current draft. Other draft changes are kept.", false);
  });
  for (const [button, container] of [[els.createAddVariantBtn, els.createReportTexts], [els.editAddVariantBtn, els.editReportTexts]]) {
    button.addEventListener("click", function () {
      container.append(createVariantRow(""));
      renumberVariantRows(container);
      markFormDirty();
    });
    container.addEventListener("click", onVariantListClick);
  }
  for (const form of [els.createForm, els.editForm]) {
    form.addEventListener("input", markFormDirty);
    form.addEventListener("change", markFormDirty);
  }
  els.templateList.addEventListener("click", onListClick);
  els.templateList.addEventListener("keydown", function (event) {
    if ((event.key === "Enter" || event.key === " ") && event.target.closest(".list-item")) {
      event.preventDefault();
      onListClick(event);
    }
  });
  resetCreateForm();
  // workspace.js reuses the draft, dirty state and HTTP/HTML helpers of this workbench.
  window.templatesLab = {
    getDraft: () => cloneCategories(state.categories),
    isDirty: () => state.dirty || state.formDirty,
    request,
    escapeHtml
  };
  refreshTemplates({ restoreStage: true }).catch(handleError);
})();
