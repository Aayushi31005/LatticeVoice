export function saveUser(user) {
  return { id: Date.now(), email: user.email };
}
