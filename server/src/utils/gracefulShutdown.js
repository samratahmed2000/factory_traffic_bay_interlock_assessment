export default function createGracefulShutdown(server, disconnectDatabase) {
  let shutdownPromise;

  return function shutdown(signal) {
    if (shutdownPromise) {
      return shutdownPromise;
    }

    console.info(`${signal} received; shutting down gracefully.`);
    shutdownPromise = new Promise((resolve) => {
      server.close((error) => resolve(error));
    })
      .then(async (serverError) => {
        await disconnectDatabase();
        if (serverError) {
          throw serverError;
        }
        console.info('HTTP server and MongoDB connection closed.');
      })
      .catch((error) => {
        process.exitCode = 1;
        console.error('Graceful shutdown failed:', error);
      });

    return shutdownPromise;
  };
}
