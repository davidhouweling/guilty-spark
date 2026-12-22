export async function hasSourceReference(env: Env, userId: string, trackerId: string): Promise<boolean> {
  const stub = env.USER_TRACKER_DO.get(env.USER_TRACKER_DO.idFromName(userId));
  await stub.initializeOwner(userId);
  return await stub.hasSourceReference(userId, trackerId);
}
