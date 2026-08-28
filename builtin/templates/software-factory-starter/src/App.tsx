import { z } from "zod"
import { useForm } from "react-hook-form"
import { zodResolver } from "@hookform/resolvers/zod"
import { toast } from "sonner"

import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/components/ui/form"
import { Input } from "@/components/ui/input"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { Badge } from "@/components/ui/badge"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog"

// 这个文件是骨架自检页，不是业务页面——证明 PocketBase SDK、Tailwind、shadcn/ui
// 组件、react-hook-form + zod 校验这几层接线正确，能跑通编译和基本交互。
// 开始做具体应用时，把这个文件的内容换成真实业务界面，组件按需从
// src/components/ui/ 挑，不用重新决策技术栈。

const demoFormSchema = z.object({
  name: z.string().min(1, "请输入名称"),
})

function DemoForm() {
  const form = useForm<z.infer<typeof demoFormSchema>>({
    resolver: zodResolver(demoFormSchema),
    defaultValues: { name: "" },
  })

  function onSubmit(values: z.infer<typeof demoFormSchema>) {
    toast.success(`已提交：${values.name}`)
    form.reset()
  }

  return (
    <Form {...form}>
      <form onSubmit={form.handleSubmit(onSubmit)} className="flex flex-col gap-4 max-w-sm">
        <FormField
          control={form.control}
          name="name"
          render={({ field }) => (
            <FormItem>
              <FormLabel>名称</FormLabel>
              <FormControl>
                <Input placeholder="输入点什么" {...field} />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
        <Button type="submit">提交</Button>
      </form>
    </Form>
  )
}

const demoRows = [
  { name: "示例记录 A", status: "运行中" as const },
  { name: "示例记录 B", status: "已停用" as const },
]

function DemoTable() {
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>名称</TableHead>
          <TableHead>状态</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {demoRows.map((row) => (
          <TableRow key={row.name}>
            <TableCell>{row.name}</TableCell>
            <TableCell>
              <Badge variant={row.status === "运行中" ? "default" : "secondary"}>{row.status}</Badge>
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  )
}

function DemoDialog() {
  return (
    <Dialog>
      <DialogTrigger asChild>
        <Button variant="outline">打开确认弹窗</Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>确认操作</DialogTitle>
          <DialogDescription>这是一个二次确认弹窗的例子。</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button onClick={() => toast("已确认")}>确认</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export default function App() {
  return (
    <div className="min-h-svh bg-background p-8">
      <Card className="mx-auto max-w-2xl">
        <CardHeader>
          <CardTitle>软件工厂起步骨架</CardTitle>
          <CardDescription>
            React + Vite + TypeScript + Tailwind CSS + shadcn/ui + PocketBase。
            这个页面是自检示例，开始做需求时替换掉。
          </CardDescription>
        </CardHeader>
        <CardContent>
          <Tabs defaultValue="form">
            <TabsList>
              <TabsTrigger value="form">表单示例</TabsTrigger>
              <TabsTrigger value="table">列表示例</TabsTrigger>
              <TabsTrigger value="dialog">弹窗示例</TabsTrigger>
            </TabsList>
            <TabsContent value="form" className="pt-4">
              <DemoForm />
            </TabsContent>
            <TabsContent value="table" className="pt-4">
              <DemoTable />
            </TabsContent>
            <TabsContent value="dialog" className="pt-4">
              <DemoDialog />
            </TabsContent>
          </Tabs>
        </CardContent>
      </Card>
    </div>
  )
}
