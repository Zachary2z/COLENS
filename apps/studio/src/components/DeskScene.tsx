import { memo, useId } from 'react'

/** A static, out-of-focus backdrop. Only the outer SVG moves with the pointer. */
export const DeskScene = memo(function DeskScene() {
  const id = useId()
  const paint = (name: string) => `url(#${id}-${name})`

  return (
    <div className="desk-scene" aria-hidden="true">
      <svg viewBox="0 0 1000 900" preserveAspectRatio="none" focusable="false">
        <defs>
          <radialGradient id={`${id}-window`} cx="36%" cy="36%" r="76%">
            <stop stopColor="#95adc2" />
            <stop offset="1" stopColor="#253342" />
          </radialGradient>
          <radialGradient id={`${id}-light`}>
            <stop stopColor="#ffdda1" />
            <stop offset=".4" stopColor="#e4a66b" stopOpacity=".63" />
            <stop offset="1" stopColor="#af734a" stopOpacity="0" />
          </radialGradient>
          <linearGradient id={`${id}-screen`} x2=".8" y2="1">
            <stop stopColor="#68839b" />
            <stop offset=".52" stopColor="#344255" />
            <stop offset="1" stopColor="#20232c" />
          </linearGradient>
          <linearGradient id={`${id}-wood`} x2=".1" y2="1">
            <stop stopColor="#52443c" />
            <stop offset=".52" stopColor="#755240" />
            <stop offset="1" stopColor="#281d1a" />
          </linearGradient>
          <linearGradient id={`${id}-cup`}>
            <stop stopColor="#362c28" />
            <stop offset=".54" stopColor="#604438" />
            <stop offset="1" stopColor="#e1b588" />
          </linearGradient>
        </defs>

        {/* Cool window light behind the monitor */}
        <rect width="1000" height="900" fill="#242329" />
        <g className="desk-window">
          <path d="M0 0H430V416H0Z" fill={paint('window')} />
          <path d="M0 158H82V264H190V206H274V306H430V420H0Z" fill="#2d3847" />
          <path d="M29 215h25m78 89h32m59-50h20m120 67h18" stroke="#dae7f1" strokeWidth="14" />
          <path d="M110 0v415M344 0v415M0 105h435" stroke="#18212c" strokeWidth="28" />
          <path d="M394 0h120v510H380Z" fill="#161920" />
        </g>
        <ellipse cx="746" cy="349" rx="366" ry="434" fill={paint('light')} opacity=".82" />

        {/* Table plane, pool of lamplight and front bevel */}
        <path d="M0 575 1000 533V824L0 791Z" fill={paint('wood')} />
        <ellipse cx="705" cy="615" rx="427" ry="119" fill={paint('light')} />
        <path d="M0 791 1000 824" stroke="#ae8460" strokeWidth="9" />
        <path d="M0 799 1000 832V900H0Z" fill="#161516" />
        <path d="M306 471h66v142h-66zM199 622l59-33h157l40 28z" fill="#16171b" />
        <path d="M81 205 553 242V505L81 520Z" fill="#0b1016" />
        <path d="M103 229 533 262V477L103 488Z" fill={paint('screen')} />
        <path d="M126 258l380 27M127 291l75 4v162h-75z" stroke="#9daab9" strokeWidth="12" fill="#222e3d" />
        <path d="M248 318h173m-173 40h226m-226 42h98" stroke="#7890a5" strokeWidth="13" />
        <path d="M102 737 186 661 503 657 554 723Z" fill="#191b20" stroke="#72675d" strokeWidth="8" />
        <path d="M175 689h316m-343 23h363" stroke="#64626a" strokeWidth="8" strokeDasharray="22 7" />

        {/* Angled task lamp, shade and the reflected glow on the cup */}
        <ellipse cx="833" cy="586" rx="100" ry="21" fill="#231b18" />
        <path d="M832 578 888 304 773 142 734 177" fill="none" stroke="#151316" strokeWidth="32" />
        <circle cx="888" cy="304" r="25" fill="#181617" />
        <g transform="rotate(17 700 230)">
          <ellipse cx="700" cy="259" rx="222" ry="121" fill={paint('light')} />
          <path d="M586 236Q602 119 700 121T814 236Z" fill="#171516" />
          <ellipse cx="700" cy="236" rx="114" ry="28" fill="#fff1c8" />
        </g>
        <ellipse cx="630" cy="705" rx="139" ry="17" fill="#2b1e1b" opacity=".85" />
        <path d="M736 619c81-55 85 69-4 57" stroke="#c09975" strokeWidth="22" fill="none" />
        <path d="M625 581h126l-9 114q-48 29-108 2z" fill={paint('cup')} />
        <ellipse cx="688" cy="581" rx="63" ry="16" fill="#211b19" stroke="#efce9e" strokeWidth="10" />
      </svg>
    </div>
  )
})
