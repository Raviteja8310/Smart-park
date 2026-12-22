import { useEffect, useId, useRef } from 'react';

/**
 * Six separate boxes for a numeric one-time code, like most apps.
 * - Typing a digit moves to the next box; Backspace on an empty box goes back.
 * - Pasting (or phone autofill of) the whole code fills every box at once.
 * - Arrow keys move between boxes.
 * `value` is the code as a string of digits (0–length characters).
 */
export default function OtpInput({ value, onChange, length = 6, label, hint, autoFocus = false, disabled = false, autoComplete = 'one-time-code', idPrefix }) {
  const generatedId = useId();
  const baseId = idPrefix || `otp-${generatedId.replace(/:/g, '')}`;
  const refs = useRef([]);
  const digits = Array.from({ length }, (_, index) => (value[index] ?? '').trim());
  // Empty boxes are kept as spaces so later digits never shift position.
  const emit = (next) => onChange(next.map((digit) => digit || ' ').join('').replace(/\s+$/, ''));

  useEffect(() => {
    if (autoFocus) refs.current[Math.min(value.trimEnd().length, length - 1)]?.focus();
    // Focus only when the boxes first appear.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const focusBox = (index) => {
    const box = refs.current[Math.max(0, Math.min(length - 1, index))];
    box?.focus();
    box?.select();
  };

  // Writes digits starting at `index` (used for single keystrokes, paste and autofill).
  const fillFrom = (index, text) => {
    const incoming = String(text).replace(/\D/g, '');
    if (!incoming) return;
    const next = digits.slice();
    let position = index;
    for (const digit of incoming) {
      if (position >= length) break;
      next[position] = digit;
      position += 1;
    }
    emit(next);
    focusBox(Math.min(position, length - 1));
  };

  const handleChange = (index, event) => {
    const raw = event.target.value;
    if (!raw) {
      const next = digits.slice();
      next[index] = '';
      emit(next);
      return;
    }
    // Autofill or a fast typist can put several characters into one box.
    const typed = raw.length > 1 && digits[index] && raw.startsWith(digits[index]) ? raw.slice(digits[index].length) : raw;
    fillFrom(index, typed);
  };

  const handleKeyDown = (index, event) => {
    if (event.key === 'Backspace' && !digits[index] && index > 0) {
      event.preventDefault();
      const next = digits.slice();
      next[index - 1] = '';
      emit(next);
      focusBox(index - 1);
    } else if (event.key === 'ArrowLeft') {
      event.preventDefault();
      focusBox(index - 1);
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      focusBox(index + 1);
    }
  };

  const handlePaste = (index, event) => {
    const pasted = event.clipboardData?.getData('text') ?? '';
    if (!/\d/.test(pasted)) return;
    event.preventDefault();
    fillFrom(pasted.replace(/\D/g, '').length >= length ? 0 : index, pasted);
  };

  return (
    <div className="auth-field auth-otp-field">
      <span id={`${baseId}-label`}>{label}</span>
      <div className="auth-otp" role="group" aria-labelledby={`${baseId}-label`}>
        {digits.map((digit, index) => (
          <input
            key={index}
            ref={(element) => { refs.current[index] = element; }}
            className={digit ? 'filled' : ''}
            value={digit}
            onChange={(event) => handleChange(index, event)}
            onKeyDown={(event) => handleKeyDown(index, event)}
            onPaste={(event) => handlePaste(index, event)}
            onFocus={(event) => event.target.select()}
            inputMode="numeric"
            pattern="[0-9]"
            autoComplete={index === 0 ? autoComplete : 'off'}
            maxLength={index === 0 ? length : 1}
            aria-label={`Digit ${index + 1} of ${length}`}
            disabled={disabled}
            required
          />
        ))}
      </div>
      {hint && <small className="auth-field-hint">{hint}</small>}
    </div>
  );
}
