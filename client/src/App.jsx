import { useEffect, useState } from 'react'

// v0.1: only proves client -> API -> database wiring. Real UI comes later.
export default function App() {
  const [health, setHealth] = useState({ state: 'loading' })

  useEffect(() => {
    fetch('/api/health')
      .then((res) => res.json().then((body) => ({ ok: res.ok, body })))
      .then(({ ok, body }) => setHealth({ state: ok ? 'ok' : 'error', body }))
      .catch((err) => setHealth({ state: 'error', body: { error: err.message } }))
  }, [])

  return (
    <main>
      <h1>Interactive Data Analysis</h1>
      <p role="status">
        API: <strong>{health.state}</strong>
      </p>
      {health.body && <pre>{JSON.stringify(health.body, null, 2)}</pre>}
    </main>
  )
}
