import { supabase } from './supabase'

export const newOrders = () => supabase.from('orders').select('id, total, status, created_at').eq('status', 'new').order('created_at', { ascending: false })

export const placeOrder = (userId: string, total: number, items: { sku: string; qty: number }[]) =>
  supabase.from('orders').insert({ user_id: userId, total, status: 'new', items })

export const myOrders = async () => {
  const { data: { user } } = await supabase.auth.getUser()
  return supabase.from('orders').select('*').eq('user_id', user!.id)
}

export const watchOrders = (onChange: () => void) =>
  supabase.channel('orders').on('postgres_changes', { event: '*', schema: 'public', table: 'orders' }, onChange).subscribe()

export const uploadMenuPhoto = (file: File) => supabase.storage.from('menu-photos').upload(`dishes/${file.name}`, file)

export const signIn = (email: string, password: string) => supabase.auth.signInWithPassword({ email, password })

export const tags = Array.from(new Set(['a', 'b']))
