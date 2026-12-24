// Adapted from Arc UI Select (https://uiarc.dev/components/select) · MIT License
"use client";

import {
  forwardRef,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ComponentPropsWithoutRef,
  type ReactNode,
} from "react";
import * as SelectPrimitive from "@radix-ui/react-select";
import { AnimatePresence, motion, useReducedMotion, type Variants } from "motion/react";
import { Check, ChevronDown, ChevronUp } from "lucide-react";
import styles from "./select.module.css";

const EMPTY_SENTINEL = "__tina_select_empty__";

const MOTION_TOKENS = {
  duration: { instant: 0.1, fast: 0.15, standard: 0.2 },
  ease: {
    enter: [0.16, 1, 0.3, 1] as const,
    standard: [0.22, 1, 0.36, 1] as const,
  },
  blur: { subtle: 2, soft: 4 },
} as const;

/** The shown value rolls in the direction of the list: a later option rises from below, an earlier one drops from above. */
const valueRoll: Variants = {
  enter: (direction: number) => ({
    opacity: 0,
    y: `${direction * 0.35}em`,
    filter: `blur(${MOTION_TOKENS.blur.soft}px)`,
  }),
  center: {
    opacity: 1,
    y: 0,
    filter: "blur(0px)",
    transition: {
      duration: MOTION_TOKENS.duration.standard,
      ease: [...MOTION_TOKENS.ease.enter],
    },
  },
  exit: (direction: number) => ({
    opacity: 0,
    y: `${direction * -0.3}em`,
    filter: `blur(${MOTION_TOKENS.blur.subtle}px)`,
    transition: {
      duration: MOTION_TOKENS.duration.fast,
      ease: [...MOTION_TOKENS.ease.standard],
    },
  }),
};

/** Reduced motion keeps a short crossfade; resting state matches valueRoll so server and client markup agree. */
const valueFade: Variants = {
  enter: { opacity: 0 },
  center: {
    opacity: 1,
    y: 0,
    filter: "blur(0px)",
    transition: { duration: MOTION_TOKENS.duration.instant },
  },
  exit: {
    opacity: 0,
    transition: { duration: MOTION_TOKENS.duration.instant },
  },
};

export interface SelectOption {
  value: string;
  label: string;
  description?: string;
  disabled?: boolean;
}

export interface SelectOptionGroup {
  label: string;
  options: ReadonlyArray<SelectOption>;
}

export interface SelectProps
  extends Omit<
    ComponentPropsWithoutRef<typeof SelectPrimitive.Root>,
    "children" | "value" | "defaultValue" | "onValueChange"
  > {
  /** Optional visible label above the trigger. When omitted, pass `ariaLabel` or pair with an external `<label htmlFor={id}>`. */
  label?: string;
  /** Accessible label for compact/toolbar triggers rendered without a visible label. */
  ariaLabel?: string;
  /** Optional leading adornment (icon and/or inline prefix label) rendered inside the trigger before the selected value. */
  leading?: ReactNode;
  /** Helper copy below the trigger, linked through `aria-describedby`. */
  description?: string;
  /** Shown when no option matches the current value. */
  placeholder?: string;
  /** Flat list of options. May be used alone or alongside `groups`. */
  options?: ReadonlyArray<SelectOption>;
  /** Grouped option sections. */
  groups?: ReadonlyArray<SelectOptionGroup>;
  /** Controlled value (empty string `""` is supported safely via an internal sentinel). */
  value?: string;
  /** Uncontrolled initial value (empty string `""` is supported safely via an internal sentinel). */
  defaultValue?: string;
  /** Fired with the selected option's raw value (including `""` when an empty-string option is chosen). */
  onValueChange?: (value: string) => void;
  /** Trigger density: `"sm"` (30px) for toolbars/filters/tables, `"md"` (38px) for forms/settings. */
  size?: "sm" | "md";
  /** Optional DOM element for the Radix portal; defaults to `document.body`. */
  portalContainer?: HTMLElement | null;
  id?: string;
  title?: string;
  className?: string;
  fieldClassName?: string;
  contentClassName?: string;
  "data-testid"?: string;
}

export const Select = forwardRef<HTMLButtonElement, SelectProps>(function Select(
  {
    label,
    ariaLabel,
    leading,
    description,
    placeholder = "Select an option",
    options = [],
    groups,
    value,
    defaultValue,
    onValueChange,
    open: openProp,
    defaultOpen,
    onOpenChange,
    size = "md",
    portalContainer,
    id,
    title,
    className,
    fieldClassName,
    contentClassName,
    disabled,
    "data-testid": dataTestId,
    ...rootProps
  },
  ref,
) {
  const generatedId = useId();
  const controlId = id ?? generatedId;
  const hintId = description ? `${controlId}-description` : undefined;
  const reduceMotion = useReducedMotion();

  const flatOptions = useMemo(() => {
    if (!groups?.length) return options;
    return [...options, ...groups.flatMap((group) => group.options)];
  }, [options, groups]);

  const hasEmptyOption = useMemo(
    () => flatOptions.some((option) => option.value === ""),
    [flatOptions],
  );

  const encodeOptionValue = useCallback(
    (raw: string) => (raw === "" && hasEmptyOption ? EMPTY_SENTINEL : raw),
    [hasEmptyOption],
  );

  const decodeOptionValue = useCallback(
    (encoded: string) => (encoded === EMPTY_SENTINEL && hasEmptyOption ? "" : encoded),
    [hasEmptyOption],
  );

  const isControlled = value !== undefined;
  const [uncontrolledValue, setUncontrolledValue] = useState<string | undefined>(defaultValue);
  const currentValue = isControlled ? value : uncontrolledValue;

  const index =
    currentValue === undefined
      ? -1
      : flatOptions.findIndex((option) => option.value === currentValue);
  const hasMatch = index >= 0;
  const shown = hasMatch ? flatOptions[index].label : placeholder;

  const [previousIndex, setPreviousIndex] = useState(index);
  const [direction, setDirection] = useState(1);
  if (previousIndex !== index) {
    setPreviousIndex(index);
    if (previousIndex >= 0 && index >= 0) {
      setDirection(index > previousIndex ? 1 : -1);
    }
  }

  const isOpenControlled = openProp !== undefined;
  const [uncontrolledOpen, setUncontrolledOpen] = useState<boolean>(defaultOpen ?? false);
  const isOpen = isOpenControlled ? openProp : uncontrolledOpen;
  const openRef = useRef(isOpen);
  openRef.current = isOpen;

  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const setTriggerRef = useCallback(
    (node: HTMLButtonElement | null) => {
      triggerRef.current = node;
      if (typeof ref === "function") ref(node);
      else if (ref) ref.current = node;
    },
    [ref],
  );

  const [inWebShell, setInWebShell] = useState(false);

  useEffect(() => {
    if (isOpen && triggerRef.current) {
      setInWebShell(Boolean(triggerRef.current.closest(".tina-web, .tina-login-shell")));
    }
  }, [isOpen]);

  const handleOpenChange = useCallback(
    (nextOpen: boolean) => {
      if (nextOpen && triggerRef.current) {
        setInWebShell(Boolean(triggerRef.current.closest(".tina-web, .tina-login-shell")));
      }
      if (!isOpenControlled) setUncontrolledOpen(nextOpen);
      onOpenChange?.(nextOpen);
    },
    [isOpenControlled, onOpenChange],
  );

  // Capture-phase Escape closes only this Select before wrapping dialogs (e.g. ui-kit/Modal).
  const handleOpenChangeRef = useRef(handleOpenChange);
  handleOpenChangeRef.current = handleOpenChange;
  useEffect(() => {
    const onCaptureKeyDown = (event: KeyboardEvent) => {
      if (!openRef.current || event.key !== "Escape") return;
      event.preventDefault();
      event.stopImmediatePropagation();
      handleOpenChangeRef.current(false);
      triggerRef.current?.focus({ preventScroll: true });
    };
    window.addEventListener("keydown", onCaptureKeyDown, true);
    return () => window.removeEventListener("keydown", onCaptureKeyDown, true);
  }, []);

  const radixValue = isControlled ? encodeOptionValue(value) : undefined;
  const radixDefaultValue =
    !isControlled && defaultValue !== undefined ? encodeOptionValue(defaultValue) : undefined;

  const renderItem = (option: SelectOption) => {
    const encoded = encodeOptionValue(option.value);
    return (
      <SelectPrimitive.Item
        key={encoded}
        value={encoded}
        disabled={option.disabled}
        className={styles.item}
      >
        <span className={styles.itemCopy}>
          <SelectPrimitive.ItemText>{option.label}</SelectPrimitive.ItemText>
          {option.description && <span className={styles.itemDesc}>{option.description}</span>}
        </span>
        <SelectPrimitive.ItemIndicator className={styles.indicator}>
          <Check size={15} strokeWidth={2} aria-hidden="true" />
        </SelectPrimitive.ItemIndicator>
      </SelectPrimitive.Item>
    );
  };

  return (
    <div
      className={[styles.field, !label ? styles.inline : "", fieldClassName]
        .filter(Boolean)
        .join(" ")}
      data-testid={dataTestId}
    >
      {label && (
        <label htmlFor={controlId} className={styles.label}>
          {label}
        </label>
      )}
      <SelectPrimitive.Root
        {...rootProps}
        value={radixValue}
        defaultValue={radixDefaultValue}
        open={isOpen}
        onOpenChange={handleOpenChange}
        disabled={disabled}
        onValueChange={(nextEncoded) => {
          const decoded = decodeOptionValue(nextEncoded);
          if (!isControlled) setUncontrolledValue(decoded);
          onValueChange?.(decoded);
        }}
      >
        <SelectPrimitive.Trigger
          ref={setTriggerRef}
          id={controlId}
          title={title}
          aria-label={!label ? ariaLabel : undefined}
          aria-describedby={hintId}
          className={[
            styles.trigger,
            size === "sm" ? styles.sizeSm : styles.sizeMd,
            className,
          ]
            .filter(Boolean)
            .join(" ")}
        >
          {/* Radix keeps the real value for assistive tech; the visible copy below animates between values. */}
          <span className={styles.srOnly}>
            <SelectPrimitive.Value placeholder={placeholder} />
          </span>
          {leading && <span className={styles.leading}>{leading}</span>}
          <span className={styles.valueText} aria-hidden="true">
            <AnimatePresence initial={false} custom={direction}>
              <motion.span
                key={
                  hasMatch && currentValue !== undefined
                    ? `value-${encodeOptionValue(currentValue)}`
                    : "placeholder"
                }
                data-placeholder={hasMatch ? undefined : ""}
                custom={direction}
                variants={reduceMotion ? valueFade : valueRoll}
                initial="enter"
                animate="center"
                exit="exit"
              >
                {shown}
              </motion.span>
            </AnimatePresence>
          </span>
          <SelectPrimitive.Icon className={styles.chevron}>
            <ChevronDown size={size === "sm" ? 14 : 16} strokeWidth={1.85} aria-hidden="true" />
          </SelectPrimitive.Icon>
        </SelectPrimitive.Trigger>
        <SelectPrimitive.Portal container={portalContainer ?? undefined}>
          <SelectPrimitive.Content
            className={[styles.content, inWebShell ? styles.webContent : "", contentClassName]
              .filter(Boolean)
              .join(" ")}
            position="popper"
            sideOffset={4}
            collisionPadding={12}
          >
            <SelectPrimitive.ScrollUpButton className={styles.scrollButton}>
              <ChevronUp size={15} strokeWidth={1.85} aria-hidden="true" />
            </SelectPrimitive.ScrollUpButton>
            <SelectPrimitive.Viewport className={styles.viewport}>
              {options.map(renderItem)}
              {groups?.map((group, groupIndex) => (
                <SelectPrimitive.Group key={group.label}>
                  {(options.length > 0 || groupIndex > 0) && (
                    <SelectPrimitive.Separator className={styles.separator} />
                  )}
                  <SelectPrimitive.Label className={styles.groupLabel}>
                    {group.label}
                  </SelectPrimitive.Label>
                  {group.options.map(renderItem)}
                </SelectPrimitive.Group>
              ))}
            </SelectPrimitive.Viewport>
            <SelectPrimitive.ScrollDownButton className={styles.scrollButton}>
              <ChevronDown size={15} strokeWidth={1.85} aria-hidden="true" />
            </SelectPrimitive.ScrollDownButton>
          </SelectPrimitive.Content>
        </SelectPrimitive.Portal>
      </SelectPrimitive.Root>
      {description && (
        <span id={hintId} className={styles.hint}>
          {description}
        </span>
      )}
    </div>
  );
});
