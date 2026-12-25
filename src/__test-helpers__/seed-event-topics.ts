import ts from "typescript";

/** The showcase projects checked here use literal names in direct events.emit calls. */
export function emittedTopics(source: string): string[] {
  const topics: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const { expression, name } = node.expression;
      if (ts.isIdentifier(expression) && expression.text === "events" && name.text === "emit") {
        const topic = node.arguments[0];
        if (!topic || !ts.isStringLiteralLike(topic)) {
          throw new Error("Cannot verify a dynamic showcase event name without running the producer");
        }
        topics.push(topic.text);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile("logic.ts", source, ts.ScriptTarget.Latest));
  return topics;
}
