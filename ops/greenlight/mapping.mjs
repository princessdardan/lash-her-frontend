import assert from 'node:assert/strict';

const inputs = 'binding region requestId sessionId target ticket'.split(' ');
const outputs = 'action awsRequest binding digest gateway region requestId sessionId status target targetId tool'.split(' ');

function checkRecord(schema, fields, required) {
  assert.equal(schema.type, 'object');
  assert.deepEqual(Object.keys(schema.properties).sort(), fields);
  assert.deepEqual([...schema.required].sort(), required);
  for (const field of fields) assert.equal(schema.properties[field].type, 'string');
}

// target is an authenticated GetGatewayTarget response. pins must be obtained
// independently of MCP. Some protocol versions omit outputs from tools/list.
export function mapTools(contract, pins, target, discovered) {
  assert.equal(target.status, 'READY');
  assert.equal(target.name, contract.name);
  assert.equal(target.targetId, pins.targetId);
  assert.equal(target.gatewayArn, pins.gatewayArn);
  const lambda = target.targetConfiguration.mcp.lambda;
  assert.equal(lambda.lambdaArn, pins.lambdaArn);
  const declared = lambda.toolSchema.inlinePayload;
  const prefix = contract.name + '___';
  const listing = discovered.filter(t => t.name.startsWith(prefix));
  assert.equal(listing.length, 2);
  assert.equal(declared.length, 2);
  return [contract.check, contract.operation].map(action => {
    const name = prefix + action;
    const tool = listing.find(t => t.name === name);
    const definition = declared.find(t => t.name === action);
    assert.ok(tool && definition);
    checkRecord(tool.inputSchema, inputs, inputs);
    checkRecord(definition.inputSchema, inputs, inputs);
    checkRecord(definition.outputSchema, outputs, ['status']);
    if (tool.outputSchema !== undefined) checkRecord(tool.outputSchema, outputs, ['status']);
    return {name, inputSchema:definition.inputSchema, outputSchema:definition.outputSchema};
  });
}
