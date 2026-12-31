export async function main() {
  const url = "SERVER_URL";
  const bad = new window.WebTransport(url, {
    serverCertificateHashes: [{ algorithm: "sha-256", value: new Uint8Array(32) }]
  });
  const failed = bad.closed.catch((e) => e.name);
  try {
    await bad.ready;
    bad.close();
    throw new Error("Wrong certificate accepted");
  } catch (e) {
    print((e as Error).name, await failed);
  }
  const client = new window.WebTransport(url, {
    protocols: ["echo"],
    serverCertificateHashes: [{ algorithm: "sha-256", value: new Uint8Array([0]) }]
  });
  const closed = client.closed.catch((e) => e.name);
  try {
    await client.ready;
    print(client.protocol);
    const data = new Uint8Array([10, 0, 255]);
    await client.datagrams.writable.getWriter().write(data);
    print((await client.datagrams.readable.getReader().read()).value.join(","));
    const pair = await client.createBidirectionalStream();
    const writer = pair.writable.getWriter();
    await writer.write(data);
    await writer.close();
    print((await pair.readable.getReader().read()).value.join(","));
    const uni = await client.createUnidirectionalStream();
    const tx = uni.getWriter();
    await tx.write(data);
    await tx.close();
    const rx = (await client.incomingUnidirectionalStreams.getReader().read()).value;
    print((await rx.getReader().read()).value.join(","));
    const remote = (await client.incomingBidirectionalStreams.getReader().read()).value;
    const payload = (await remote.readable.getReader().read()).value;
    print(payload.join(","));
    const reply = remote.writable.getWriter();
    await reply.write(payload);
    await reply.close();
    const result = await closed;
    print(result.closeCode, result.reason);
  } finally {
    client.close();
  }
}
