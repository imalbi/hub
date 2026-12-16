export const dangerConfirmationHint = "Hub chiede conferma all'utente prima di eseguire: chiamalo direttamente.";

export type AssistantToolAction = {
  path: string;
  label: string;
  description: string;
  danger?: boolean;
  schema: object | null;
};

export type AssistantTool = {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: object;
  };
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Strips the `confirmed` field from danger-tool schemas so the model calls the tool directly and Hub asks the user. */
function stripConfirmed(schema: object): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key === 'properties' && isRecord(value)) {
      const next: Record<string, unknown> = {};
      for (const [propKey, propVal] of Object.entries(value)) {
        if (propKey !== 'confirmed') next[propKey] = propVal;
      }
      out.properties = next;
    } else if (key === 'required' && Array.isArray(value)) {
      const next = value.filter((item) => item !== 'confirmed');
      if (next.length > 0) out.required = next;
    } else if (key === 'allOf' && Array.isArray(value)) {
      out.allOf = value.map((item) => (isRecord(item) ? stripConfirmed(item) : item));
    } else {
      out[key] = value;
    }
  }
  return out;
}

/** Builds OpenAI-compatible tool definitions shared by live assistant turns and `assistant:eval`. */
export function assistantTools(actions: readonly AssistantToolAction[]): AssistantTool[] {
  return actions.map((action) => {
    const base = `${action.label}. ${action.description}`;
    const description = action.danger
      ? base.endsWith('.')
        ? `${base} ${dangerConfirmationHint}`
        : `${base}. ${dangerConfirmationHint}`
      : base;
    const parameters = action.danger
      ? action.schema
        ? stripConfirmed(action.schema)
        : { type: 'object' }
      : (action.schema ?? { type: 'object' });

    return {
      type: 'function',
      function: {
        name: action.path.replaceAll('.', '_'),
        description,
        parameters,
      },
    };
  });
}
