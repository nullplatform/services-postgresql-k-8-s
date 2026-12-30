import net from "node:net";

/**
 * A TCP server in place of a database, for the tests that need none: it counts the connections it
 * gets, and either drops each at once (`drop`) or holds it without a word (`hold`) until `release`.
 */
export async function standIn(behavior: "drop" | "hold") {
  const held = new Set<net.Socket>();
  let reached = 0;
  const server = net.createServer((socket) => {
    reached++;
    socket.on("error", () => {});
    if (behavior === "drop") return void socket.destroy();
    held.add(socket);
    socket.on("close", () => held.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const release = () => {
    for (const socket of held) socket.destroy();
  };
  return {
    address: { host: "127.0.0.1", port: (server.address() as net.AddressInfo).port },
    reached: () => reached,
    release,
    close: () => {
      release();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
