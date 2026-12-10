export function assertIntegrationDatabase(
  database = process.env.DB_NAME,
  synchronize = process.env.DB_SYNCHRONIZE === 'true',
): void {
  if (
    !database ||
    !/^nestjs-integration-testing(?:-[a-z0-9]+)*$/.test(database)
  ) {
    throw new Error(
      'Integration tests require a dedicated DB_NAME: nestjs-integration-testing or nestjs-integration-testing-<suffix>.',
    );
  }

  if (synchronize) {
    throw new Error('Integration tests require DB_SYNCHRONIZE to be disabled.');
  }
}
