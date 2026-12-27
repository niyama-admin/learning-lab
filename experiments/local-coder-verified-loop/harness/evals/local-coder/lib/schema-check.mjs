/**
 * A check of a tool call's arguments against the JSON schema of its tool (the subset the eval's schemas use: type, required,
 * properties, items, minimum/maximum, minLength/maxLength, minItems/maxItems). The real tool layer rejects malformed arguments with a
 * validation error; the eval runs the executors without that layer, so this check stands in for it and counts a violation as a
 * protocol failure of the model.
 */
export function checkArguments(schema, value, path = 'arguments') {
  const problems = [];
  const type = schema.type;
  const kind = Array.isArray(value) ? 'array' : value === null ? 'null' : Number.isInteger(value) ? 'integer' : typeof value;
  if (type === 'object' && kind !== 'object') return [`${path}: expected an object`];
  if (type === 'array' && kind !== 'array') return [`${path}: expected an array`];
  if (type === 'string' && kind !== 'string') return [`${path}: expected a string`];
  if (type === 'integer' && kind !== 'integer') return [`${path}: expected an integer`];
  if (type === 'object') {
    for (const key of schema.required ?? []) if (!(key in value)) problems.push(`${path}.${key}: required`);
    for (const [key, child] of Object.entries(value)) {
      if (schema.properties?.[key]) problems.push(...checkArguments(schema.properties[key], child, `${path}.${key}`));
      else if (schema.properties) problems.push(`${path}.${key}: not a parameter of this tool`);
    }
  } else if (type === 'array') {
    if (schema.minItems !== undefined && value.length < schema.minItems) problems.push(`${path}: needs at least ${schema.minItems} item(s)`);
    if (schema.maxItems !== undefined && value.length > schema.maxItems) problems.push(`${path}: allows at most ${schema.maxItems} item(s)`);
    if (schema.items) value.forEach((item, index) => problems.push(...checkArguments(schema.items, item, `${path}[${index}]`)));
  } else if (type === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) problems.push(`${path}: shorter than ${schema.minLength}`);
    if (schema.maxLength !== undefined && value.length > schema.maxLength) problems.push(`${path}: longer than ${schema.maxLength}`);
  } else if (type === 'integer') {
    if (schema.minimum !== undefined && value < schema.minimum) problems.push(`${path}: below ${schema.minimum}`);
    if (schema.maximum !== undefined && value > schema.maximum) problems.push(`${path}: above ${schema.maximum}`);
  }
  return problems;
}

/** The problems of one tool call (`{ function: { name, arguments } }` as Ollama returns it), or [] when it is well formed. */
export function checkToolCall(tools, call) {
  const name = call?.function?.name;
  const tool = tools.find((candidate) => candidate.function.name === name);
  if (!tool) return [`unknown tool ${JSON.stringify(name)}`];
  let args;
  try { args = typeof call.function.arguments === 'string' ? JSON.parse(call.function.arguments) : call.function.arguments; } catch { return ['arguments are not valid JSON']; }
  const problems = checkArguments(tool.function.parameters, args);
  if (name === 'apply_repository_patch') {
    const modes = ['replacements', 'content', 'append'].filter((key) => args[key] !== undefined && args[key] !== null);
    if (modes.length !== 1) problems.push('apply_repository_patch needs exactly one of replacements, content, append');
  }
  return problems;
}
