import { PartyPopper } from "lucide-react";

export const paymentDialogClass = "w-[95vw] max-w-lg max-h-[90vh] overflow-y-auto bg-white dark:bg-black border border-gray-200 dark:border-primary/20 p-0 shadow-lg shadow-primary/10";

export function PaymentSuccessHeader({ description }: { description: string }) {
  return (
    <div className="flex flex-col items-center">
      <div className="relative">
        <div className="absolute inset-0 rounded-full bg-green-500/20 blur-xl animate-pulse" />
        <div className="relative w-20 h-20 rounded-full bg-gradient-to-br from-green-500/30 to-green-500/10 border border-green-500/30 flex items-center justify-center">
          <PartyPopper className="w-10 h-10 text-green-400" />
        </div>
      </div>
      <h3 className="text-2xl font-bold text-gray-900 dark:text-white mt-6">
        Payment Successful
      </h3>
      <p className="text-gray-400 mt-2">
        {description}
      </p>
    </div>
  );
}
