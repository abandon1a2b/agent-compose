import { useEffect, useRef, useState, type FormEvent } from "react";
import { CheckCircle2, ClipboardList, ExternalLink, MessageCircleQuestion, ShieldCheck } from "lucide-react";
import type { Card } from "../../../src/interactions.ts";
import type { FormField, FormOption } from "../../../src/form-interaction.ts";
import { ApiError, api, jsonRequest, type FormValues } from "./api";
import { Badge } from "./components/ui/badge";
import { Button } from "./components/ui/button";
import { Card as Surface, CardContent, CardHeader, CardTitle } from "./components/ui/card";
import { Input } from "./components/ui/input";
import { NativeSelect, NativeSelectOption } from "./components/ui/native-select";
import { Textarea } from "./components/ui/textarea";

type InteractionProps = {
  card: Card;
  sessionId?: string;
  busy: boolean;
  initialValues?: FormValues;
  saveDraft: (values: FormValues) => void;
  send: (text: string) => void;
  submit: (values: FormValues, requestId: string) => Promise<void>;
  update: (card: Card) => void;
};

export function Interaction(props: InteractionProps) {
  const { card, busy, send } = props;
  const Icon = card.kind === "form" ? ClipboardList : card.kind === "confirmation" ? ShieldCheck : MessageCircleQuestion;
  return (
    <Surface className="mt-4 gap-3 rounded-xl border-border/90 bg-card py-4 text-sm shadow-none">
      <CardHeader className="gap-0 px-4">
        <CardTitle className="flex items-center gap-2 text-sm leading-6">
          <Icon className="size-4 text-primary" />{card.title}
        </CardTitle>
      </CardHeader>
      <CardContent className="px-4">
        {card.kind === "form" && <Form {...props} />}
        {card.kind === "confirmation" && <Confirmation {...props} />}
        {card.kind === "question" && <div className="flex flex-wrap gap-2">
          {card.options?.map((option, index) => (
            <Button key={index} size="sm" variant="outline" disabled={busy} onClick={() => send(option)}>{option}</Button>
          ))}
        </div>}
      </CardContent>
    </Surface>
  );
}

function Form({ card, sessionId, busy, initialValues, saveDraft, submit }: InteractionProps) {
  const [values, setValues] = useState<FormValues>(initialValues ?? {});
  const currentValues = useRef(values);
  const [unavailable, setUnavailable] = useState(() => new Set(card.fields?.filter((field) => field.optionsKey).map((field) => field.id)));
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [feedback, setFeedback] = useState("");
  const [expired, setExpired] = useState(false);
  const [version, setVersion] = useState<Record<string, number>>({});
  const requestId = useRef(crypto.randomUUID());
  const complete = card.status === "completed";
  const disabled = complete || expired || busy || !sessionId;

  function onValue(id: string, value: FormValues[string], clearError = true) {
    const next = { ...currentValues.current, [id]: value };
    currentValues.current = next;
    setValues(next);
    saveDraft(next);
    if (clearError) setErrors((current) => ({ ...current, [id]: "" }));
  }

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (disabled || unavailable.size) return;
    setFeedback("");
    setErrors({});
    const normalized: FormValues = {};
    for (const field of card.fields ?? []) {
      const value = Object.hasOwn(values, field.id) ? values[field.id] : "";
      normalized[field.id] = field.type === "number" ? (value === "" ? null : Number(value)) : value;
    }
    try {
      await submit(normalized, requestId.current);
    } catch (error) {
      setFeedback((error as Error).message);
      if (error instanceof ApiError) {
        setErrors(error.fieldErrors ?? {});
        if (["stale_interaction", "interaction_already_answered"].includes(error.code ?? "")) setExpired(true);
        if (error.fieldErrors) {
          const failed = new Set(Object.keys(error.fieldErrors));
          setVersion((current) => Object.fromEntries((card.fields ?? []).map(({ id }) =>
            [id, (Object.hasOwn(current, id) ? current[id] : 0) + Number(failed.has(id))])));
        }
      }
    }
  }

  return (
    <form className="space-y-3" onSubmit={onSubmit}>
      {card.fields?.map((field) => {
        const source = complete ? card.values ?? {} : values;
        const value = Object.hasOwn(source, field.id) ? source[field.id] as FormValues[string] : "";
        const fieldError = Object.hasOwn(errors, field.id) ? errors[field.id] : undefined;
        return <FormControl key={field.id} {...{
          cardId: card.id, sessionId, field, value, disabled, complete, fieldError,
          version: Object.hasOwn(version, field.id) ? version[field.id] : 0,
          onValue: (value: FormValues[string], clearError?: boolean) => onValue(field.id, value, clearError),
          setAvailability(available: boolean) {
            setUnavailable((current) => {
              const next = new Set(current);
              if (available) next.delete(field.id);
              else next.add(field.id);
              return next;
            });
          },
        }} />;
      })}
      {feedback && <p role="alert" className="text-sm text-destructive">{errors._form || feedback}</p>}
      {complete ? <Badge variant="secondary"><CheckCircle2 />已回复</Badge> :
        <Button size="sm" type="submit" disabled={disabled || unavailable.size > 0}>
          {card.submitLabel ?? "提交信息"}
        </Button>}
    </form>
  );
}

function FormControl({
  cardId, sessionId, field, value, disabled, complete, fieldError, version, onValue, setAvailability,
}: {
  cardId: string; sessionId?: string; field: FormField; value: FormValues[string];
  disabled: boolean; complete: boolean; fieldError?: string; version: number;
  onValue: (value: FormValues[string], clearError?: boolean) => void; setAvailability: (available: boolean) => void;
}) {
  const [dynamic, setDynamic] = useState<FormOption[]>();
  const [loadingError, setLoadingError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const onAvailability = useRef(setAvailability);
  onAvailability.current = setAvailability;
  const selection = useRef({ value, onValue });
  selection.current = { value, onValue };
  useEffect(() => {
    if (!field.optionsKey || !sessionId || complete) return;
    const controller = new AbortController();
    setDynamic(undefined);
    setLoadingError("");
    onAvailability.current(false);
    const query = new URLSearchParams({ sessionId, fieldId: field.id });
    api<{ options: FormOption[] }>(`/interactions/${encodeURIComponent(cardId)}/options?${query}`, { signal: controller.signal })
      .then(({ options }) => {
        if (controller.signal.aborted) return;
        setDynamic(options);
        const { value, onValue } = selection.current;
        const available = new Set(options.map((item) => item.value));
        if (Array.isArray(value)) {
          const selected = value.filter((item) => available.has(item));
          if (selected.length !== value.length) onValue(selected, false);
        } else if (typeof value === "string" && value && !available.has(value)) {
          onValue("", false);
        }
        onAvailability.current(true);
      }, (error: Error) => {
        if (!controller.signal.aborted) setLoadingError(error.message);
      });
    return () => controller.abort();
  }, [cardId, sessionId, field.id, field.optionsKey, version, attempt, complete]);

  const id = `${cardId}-${field.id}`;
  const label = field.label + (field.unit ? `（${field.unit}）` : "") + (field.required ? " *" : "");
  const options = field.optionsKey ? dynamic ?? [] : (field.options ?? []).map((value) => ({ value, label: value }));
  const current = Array.isArray(value) ? value : typeof value === "string" ? [value] : [];
  const props = {
    id,
    name: field.id,
    disabled: disabled || Boolean(field.optionsKey && !dynamic),
    required: field.required,
    "aria-invalid": Boolean(fieldError),
    "aria-describedby": fieldError ? id + "-error" : undefined,
  };
  return (
    <div className="space-y-1.5">
      <label htmlFor={id} className="text-sm font-medium">{label}</label>
      {complete ? (
        <p className="rounded-md border bg-muted/45 px-3 py-2">
          {Array.isArray(value) ? value.map((item) => options.find((entry) => entry.value === item)?.label ?? item).join("、")
            : options.find((entry) => entry.value === value)?.label ?? (String(value ?? "") || "—")}
        </p>
      ) : field.type === "select" ? (
        <NativeSelect {...props} value={options.some((item) => item.value === value) ? String(value) : ""} onChange={(event) => onValue(event.target.value)}>
          <NativeSelectOption value="">请选择</NativeSelectOption>
          {options.map((item) => <NativeSelectOption key={item.value} value={item.value}>{item.label}</NativeSelectOption>)}
        </NativeSelect>
      ) : field.type === "multiselect" ? (
        <fieldset id={id} disabled={props.disabled} aria-label={label} aria-describedby={props["aria-describedby"]} className="grid max-h-44 gap-2 overflow-auto rounded-md border px-3 py-2 empty:hidden">
          {options.map((item) => <label className="flex items-center gap-2" key={item.value}>
            <input type="checkbox" className="size-4 accent-primary" checked={current.includes(item.value)} onChange={(event) => {
              const available = current.filter((selected) => options.some((option) => option.value === selected));
              onValue(event.target.checked ? [...available, item.value] : available.filter((value) => value !== item.value));
            }} />{item.label}
          </label>)}
        </fieldset>
      ) : field.type === "textarea" ? (
        <Textarea {...props} value={String(value ?? "")} rows={3} placeholder={field.placeholder} maxLength={field.maxLength ?? 2000} onChange={(event) => onValue(event.target.value)} />
      ) : (
        <Input {...props} value={String(value ?? "")} type={field.type === "number" ? "number" : "text"}
          min={field.min} max={field.max} step={field.type === "number" ? "any" : undefined}
          placeholder={field.placeholder} maxLength={field.maxLength ?? 2000} onChange={(event) => onValue(event.target.value)} />
      )}
      {!complete && field.optionsKey && !options.length && (
        <p className="flex items-center gap-2 text-xs text-muted-foreground" role="status">
          {loadingError || (dynamic ? "暂无可选项" : "正在加载选项…")}
          {(loadingError || dynamic) && <Button type="button" size="xs" variant="ghost" disabled={disabled} onClick={() => setAttempt(attempt + 1)}>重新加载</Button>}
        </p>
      )}
      {fieldError && <p id={id + "-error"} className="text-xs text-destructive">{fieldError}</p>}
    </div>
  );
}

function safeUrl(value: string, image = false) {
  try {
    const url = new URL(value, image ? location.origin : undefined);
    if (image) return url.origin === location.origin && url.pathname.startsWith("/images/") ? url.href : undefined;
    return ["https:", "http:"].includes(url.protocol) ? url.href : undefined;
  } catch {
    return undefined;
  }
}

function Confirmation({ card, sessionId, busy, update }: InteractionProps) {
  const [working, setWorking] = useState(false);
  const [feedback, setFeedback] = useState("");
  const snapshot = card.snapshot as {
    subject?: { name: string }; draft?: Record<string, unknown>; execution?: { label?: string; simulated?: boolean };
  } | undefined;
  const complete = card.status === "completed";
  const url = typeof card.result?.url === "string" ? safeUrl(card.result.url) : undefined;
  async function confirm() {
    setWorking(true);
    setFeedback("");
    try {
      const result = await api<{ card: Card; result?: Card["result"]; status: string; error?: string }>(
        `/interactions/${encodeURIComponent(card.id)}/confirm`, jsonRequest("POST", { sessionId }),
      );
      update({ ...result.card, result: result.result });
      setFeedback(typeof result.result?.message === "string"
        ? result.result.message
        : result.status === "failed" ? result.error ?? "执行失败，可以重试。" : "");
    } catch (error) {
      setFeedback((error as Error).message);
    } finally {
      setWorking(false);
    }
  }
  return (
    <div className="space-y-3">
      <p className="text-muted-foreground">{snapshot?.execution?.label ?? "执行目标"}{snapshot?.execution?.simulated ? " · 模拟执行" : ""} · 草稿版本 {card.version}</p>
      {snapshot?.subject?.name && <p className="text-muted-foreground">主体：{snapshot.subject.name}</p>}
      <dl className="space-y-2 rounded-lg border bg-muted/40 p-3">
        {Object.entries(snapshot?.draft ?? {}).map(([key, value]) => (
          <div key={key} className="space-y-1">
            <dt className="font-medium">{key}</dt>
            <dd className="whitespace-pre-wrap break-words text-muted-foreground">{Array.isArray(value) ? value.join("\n") : String(value ?? "")}</dd>
            {Array.isArray(value) && value.map((item, index) => {
              const source = typeof item === "string" ? safeUrl(item, true) : undefined;
              return source ? <img key={index} src={source} alt="草稿图片" className="max-h-36 rounded-md" /> : null;
            })}
          </div>
        ))}
      </dl>
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" disabled={busy || working || complete || card.executionStatus === "execution_unknown" || !sessionId}
          onClick={() => void confirm()}>
          {complete ? "已完成" : working ? "正在执行…" : card.executionStatus === "execution_unknown"
            ? "结果待核对" : card.executionStatus === "executing" ? "查看执行状态" : "确认执行"}
        </Button>
        {url && <Button asChild variant="outline" size="sm"><a href={url} target="_blank" rel="noreferrer">查看结果 <ExternalLink /></a></Button>}
      </div>
      {(feedback || card.executionStatus) && <p role="status">{feedback ||
        (card.executionStatus === "execution_unknown" ? "执行结果待核对，请先查看下游结果。" : "执行正在进行或结果待核对。")}</p>}
    </div>
  );
}
