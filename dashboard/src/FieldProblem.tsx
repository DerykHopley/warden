// What's wrong with a form's field, in one sentence under its control (#1215, #1232), for the forms outside the Laptop
// profile form, which keeps its own copy in its section.

/** The id of the sentence under the control with id `controlId`. */
export const problemIdOf = (controlId: string) => `${controlId}-problem`;

/**
 * A control's attributes for its sentence: `aria-invalid`, and `aria-describedby` naming the sentence, while it has
 * one; nothing otherwise.
 */
export const problemAttributes = (controlId: string, sentence: string | undefined) =>
  sentence === undefined
    ? {}
    : { "aria-invalid": "true" as const, "aria-describedby": problemIdOf(controlId) };

/**
 * A field's sentence under its control, which names it in `aria-describedby`. No alert role: focus goes to the first
 * field with one, which reads its sentence out with it.
 */
export function FieldProblem(props: { controlId: string; sentence: string | undefined }) {
  return props.sentence === undefined ? null : (
    <p id={problemIdOf(props.controlId)} className="field-problem">
      {props.sentence}
    </p>
  );
}
