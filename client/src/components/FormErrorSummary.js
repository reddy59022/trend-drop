import React from 'react';

/**
 * One announced summary of a failed submit (WCAG 3.3.1 Error Identification and
 * 3.3.3 Error Suggestion).
 *
 * WHY a summary as well as inline messages: on a long form the first invalid
 * field can be several screens away from the submit button, so a screen-reader
 * user who only gets an inline message has no idea anything else is wrong. The
 * summary is rendered at the top of the form, is announced (`role="alert"`) and
 * receives focus on submit, and every item links to the field it describes —
 * including fields on another step of a wizard, which is why callers can supply
 * `onSelect` instead of relying on the browser's anchor jump.
 *
 * Props:
 *   errors     — [{ id, message }], in the form's visual order
 *   summaryRef — ref used to focus the summary after a failed submit
 *   onSelect   — optional (id) => void; defaults to focusing that element
 */
const FormErrorSummary = ({
  id = 'form-error-summary',
  title = 'There is a problem',
  errors,
  summaryRef,
  onSelect,
}) => {
  if (!errors || errors.length === 0) return null;
  const titleId = `${id}-title`;

  return (
    <div
      id={id}
      ref={summaryRef}
      tabIndex={-1}
      role="alert"
      aria-labelledby={titleId}
      style={{
        background: 'rgba(255, 77, 109, 0.08)',
        border: '1px solid var(--td-error)',
        borderLeft: '4px solid var(--td-error)',
        borderRadius: 'var(--td-radius-sm)',
        padding: 'var(--td-space-md)',
        marginBottom: 'var(--td-space-md)',
        outline: 'none',
      }}
    >
      <h3
        id={titleId}
        style={{ fontSize: 15, fontWeight: 700, color: 'var(--td-error)', marginBottom: 8 }}
      >
        {title}
      </h3>
      <ul style={{ margin: 0, paddingLeft: 20, fontSize: 13, lineHeight: 1.7 }}>
        {errors.map((error) => (
          <li key={error.id}>
            <a
              href={`#${error.id}`}
              style={{ color: 'var(--td-error)', textDecoration: 'underline' }}
              onClick={(event) => {
                event.preventDefault();
                if (onSelect) onSelect(error.id);
                else document.getElementById(error.id)?.focus();
              }}
            >
              {error.message}
            </a>
          </li>
        ))}
      </ul>
    </div>
  );
};

export default FormErrorSummary;
