import { useState } from 'react'
import { hive } from '../hive'

export const Login = () => {
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [name, setName] = useState('')
  return (
    <form>
      <input type="email" value={email} onChange={(event) => setEmail(event.target.value)} />
      <input type="password" value={password} onChange={(event) => setPassword(event.target.value)} />
      <button type="button" onClick={() => hive.auth.signIn({ email, password })}>Войти</button>
      <button type="button" onClick={() => hive.auth.signUp({ email, password, name })}>Зарегистрироваться</button>
      <input value={name} onChange={(event) => setName(event.target.value)} />
    </form>
  )
}
