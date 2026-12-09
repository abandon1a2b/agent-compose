function renderChoices(control, options, value, el) {
  control.replaceChildren();
  if (!control.multiple) {
    const empty = el("option", "请选择");
    empty.value = "";
    control.append(empty);
  }
  for (const option of options) {
    const node = el("option", option.label);
    node.value = option.value;
    control.append(node);
  }
  if (control.multiple) {
    for (const option of control.options)
      option.selected = Array.isArray(value) && value.includes(option.value);
  } else control.value = options.some((option) => option.value === value) ? value : "";
}

async function fetchOptions(cardId, sessionId, fieldId) {
  const params = new URLSearchParams({ sessionId, fieldId });
  const response = await fetch(`/interactions/${encodeURIComponent(cardId)}/options?${params}`);
  const body = await response.json();
  if (!response.ok) throw new Error(body.error ?? "读取选项失败");
  return body.options;
}

/** Renders only the allowlisted form protocol, with no business field branches. */
export function renderForm(card, { el, sessionId, submitForm, save, isBusy }) {
  const form = el("form");
  form.className = "reply-form";
  const controls = Object.create(null);
  const waiting = new Set();
  card.localValues ??= Object.create(null);
  const locked = card.status === "completed" || card.status === "expired";
  const submit = el(
    "button",
    card.status === "completed" ? "已回复" : (card.submitLabel ?? "提交信息"),
  );
  submit.type = "submit";
  const updateSubmit = () => { submit.disabled = locked || isBusy() || waiting.size > 0; };
  for (const f of card.fields ?? []) {
    const wrapper = el(
      "label",
      `${f.label}${f.unit ? "（" + f.unit + "）" : ""}${f.required ? " *" : ""}`,
    );
    const value = card.values && Object.hasOwn(card.values, f.id)
      ? card.values[f.id]
      : Object.hasOwn(card.localValues, f.id) ? card.localValues[f.id] : undefined;
    let control;
    let optionFeedback;
    if (f.type === "select" || f.type === "multiselect") {
      control = el("select");
      control.multiple = f.type === "multiselect";
      if (f.optionsKey && !locked) {
        const status = el("small", "", "muted");
        status.setAttribute("role", "status");
        const retry = el("button", "重新加载选项");
        retry.type = "button";
        optionFeedback = el("div");
        optionFeedback.append(status, retry);
        const load = async (refresh = false) => {
          waiting.add(f.id);
          control.disabled = true;
          retry.hidden = true;
          status.textContent = "正在加载选项…";
          updateSubmit();
          card.optionLoads ??= Object.create(null);
          if (refresh || !card.optionLoads[f.id]) {
            card.optionLoads[f.id] = fetchOptions(card.id, sessionId, f.id)
              .then((options) => ({ options }), (error) => ({ error: error.message }));
          }
          const { options, error } = await card.optionLoads[f.id];
          if (error) {
            status.textContent = error;
            retry.hidden = false;
            return;
          }
          const selected = Object.hasOwn(card.localValues, f.id) ? card.localValues[f.id] : value;
          renderChoices(control, options, selected, el);
          status.textContent = options.length ? "" : "暂无可选项";
          retry.hidden = options.length > 0;
          control.disabled = isBusy();
          waiting.delete(f.id);
          updateSubmit();
        };
        retry.onclick = () => { if (!isBusy()) void load(true); };
        void load();
      } else {
        // Completed dynamic fields can be shown using the submitted values.
        const choices = f.optionsKey ? (Array.isArray(value) ? value : value ? [value] : []) : f.options ?? [];
        renderChoices(control, choices.map((item) => ({ value: item, label: item })), value, el);
      }
    } else {
      control = el(f.type === "textarea" ? "textarea" : "input");
      if (f.type === "number") {
        control.type = "number";
        control.step = "any";
        if (f.min !== undefined) control.min = f.min;
        if (f.max !== undefined) control.max = f.max;
      } else control.maxLength = f.maxLength ?? 2000;
      if (f.type === "textarea") control.rows = 3;
      control.placeholder = f.placeholder ?? "";
      control.value = value ?? "";
    }
    control.required = !!f.required;
    control.disabled = locked || isBusy() || waiting.has(f.id);
    control.name = f.id;
    const err = el("small", card.fieldErrors?.[f.id] ?? "", "field-error");
    err.id = `${card.id}-${f.id}-error`;
    control.setAttribute("aria-describedby", err.id);
    control.oninput = () => {
      card.localValues[f.id] = control.multiple
        ? [...control.selectedOptions].map((o) => o.value)
        : control.value;
      err.textContent = "";
      save();
    };
    controls[f.id] = control;
    wrapper.append(control, err);
    form.append(wrapper);
    if (optionFeedback) form.append(optionFeedback);
  }
  const feedback = el(
    "p",
    card.status === "completed"
      ? "已回复"
      : card.status === "expired"
        ? "表单已失效，请在对话中请求新表单"
        : (card.fieldErrors?._form ??
          card.formError ??
          "填写后继续对话；提交信息不代表确认执行。"),
    "muted",
  );
  updateSubmit();
  form.onsubmit = async (event) => {
    event.preventDefault();
    if (isBusy() || locked || waiting.size) return;
    const values = {};
    for (const f of card.fields ?? []) {
      const control = controls[f.id];
      values[f.id] =
        f.type === "multiselect"
          ? [...control.selectedOptions].map((o) => o.value)
          : f.type === "number"
            ? control.value === ""
              ? null
              : Number(control.value)
            : control.value;
    }
    submit.disabled = true;
    await submitForm(card, values);
  };
  form.append(feedback, submit);
  return form;
}
