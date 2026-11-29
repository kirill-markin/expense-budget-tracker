export class ChatSandboxResponseError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "ChatSandboxResponseError";
  }
}

// Lambda owns FunctionError reporting. Keep the serialized response error name for existing consumers.
export class ChatSandboxFunctionError extends ChatSandboxResponseError {}
