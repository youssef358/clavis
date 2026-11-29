// Test fixture: a validator worker that dies while starting, as a failed import of jsdom or
// mermaid would make the real one do.
throw new Error("the validator worker failed to start");
