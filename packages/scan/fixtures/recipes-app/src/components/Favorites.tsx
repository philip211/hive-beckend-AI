import { useEffect, useState } from 'react'
import { hive } from '../hive'

export const Favorites = ({ user, recipeId }: { user: { id: string }; recipeId: string }) => {
  const [ids, setIds] = useState<string[]>([])
  useEffect(() => {
    hive.data('favorites').where({ userId: user.id }).live((rows: { recipeId: string }[]) => setIds(rows.map((row) => row.recipeId)))
  }, [user.id])
  const add = () => hive.data('favorites').insert({ userId: user.id, recipeId })
  const remove = () => hive.data('favorites').where({ userId: user.id, recipeId }).delete()
  return <button onClick={ids.includes(recipeId) ? remove : add}>★</button>
}
