import { saveUser } from './auth.js';

export function signup(user) {
  return saveUser(user);
}
