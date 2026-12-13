import { useState } from 'react'
import { hive } from '../hive'
import type { Ingredient } from '../types'

export const NewRecipe = ({ user }: { user: { id: string } }) => {
  const [title, setTitle] = useState('')
  const [ingredients] = useState<Ingredient[]>([])
  const [photo, setPhoto] = useState<File | null>(null)

  const save = async () => {
    const photoUrl = photo ? await hive.files.upload('recipe-photos', photo) : undefined
    await hive.data('recipes').insert({
      title,
      ingredients,
      authorId: user.id,
      createdAt: new Date().toISOString(),
      cookMinutes: 30,
      rating: 5,
      photoUrl,
      difficulty: 'easy',
    })
  }

  return (
    <form onSubmit={save}>
      <input value={title} onChange={(event) => setTitle(event.target.value)} />
      <input type="file" accept="image/*" onChange={(event) => setPhoto(event.target.files?.[0] ?? null)} />
    </form>
  )
}
